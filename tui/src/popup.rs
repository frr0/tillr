//! Generic nested popup menu (used by `/copy`, `/chats`, and later `/options`).

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

#[derive(Debug, Clone)]
pub enum ItemKind {
    /// Leaf item; running it reports its `id`.
    Action(String),
    Submenu(Vec<PopupItem>),
    Toggle {
        id: String,
        on: bool,
    },
}

#[derive(Debug, Clone)]
pub struct PopupItem {
    pub label: String,
    /// Optional right-hand value.
    pub value: Option<String>,
    pub kind: ItemKind,
    /// Extra text matched by the filter but not displayed.
    pub search: Option<String>,
    /// Only listed once a filter is typed (reachable by search, not by scrolling).
    pub hidden_unfiltered: bool,
}

impl PopupItem {
    pub fn action(label: impl Into<String>, id: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            value: None,
            kind: ItemKind::Action(id.into()),
            search: None,
            hidden_unfiltered: false,
        }
    }

    pub fn with_search(mut self, search: impl Into<String>) -> Self {
        self.search = Some(search.into());
        self
    }

    pub fn hidden_unless_filtered(mut self) -> Self {
        self.hidden_unfiltered = true;
        self
    }

    pub fn with_value(mut self, value: impl Into<String>) -> Self {
        self.value = Some(value.into());
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PopupOutcome {
    None,
    Close,
    Run(String),
    Toggled(String, bool),
}

#[derive(Debug, Clone)]
pub struct Popup {
    pub title: String,
    root: Vec<PopupItem>,
    /// Indices of the submenus opened so far (the parent selections).
    path: Vec<usize>,
    pub selected: usize,
    /// Optional footer hint replacing the default key help.
    pub hint: Option<String>,
    /// Live type-to-filter query; `None` when the popup has no filter input.
    filter: Option<String>,
    /// Title and hint of one specific submenu level.
    level: Option<LevelHeader>,
}

#[derive(Debug, Clone)]
struct LevelHeader {
    path: Vec<usize>,
    title: String,
    hint: String,
}

impl Popup {
    pub fn new(title: impl Into<String>, items: Vec<PopupItem>) -> Self {
        Self {
            title: title.into(),
            root: items,
            path: Vec::new(),
            selected: 0,
            hint: None,
            filter: None,
            level: None,
        }
    }

    /// Replaces title and footer hint while the submenu at `path` is open.
    pub fn with_level_header(
        mut self,
        path: Vec<usize>,
        title: impl Into<String>,
        hint: impl Into<String>,
    ) -> Self {
        self.level = Some(LevelHeader {
            path,
            title: title.into(),
            hint: hint.into(),
        });
        self
    }

    fn level_header(&self) -> Option<&LevelHeader> {
        self.level.as_ref().filter(|l| l.path == self.path)
    }

    /// Footer hint of the current level, when it overrides the default.
    pub fn current_hint(&self) -> Option<&str> {
        self.level_header()
            .map(|l| l.hint.as_str())
            .or(self.hint.as_deref())
    }

    /// Opts in to a type-to-filter input (case-insensitive on label and value).
    pub fn with_filter(mut self) -> Self {
        self.filter = Some(String::new());
        self
    }

    /// Current filter query, or `None` when filtering is not enabled.
    pub fn filter(&self) -> Option<&str> {
        self.filter.as_deref()
    }

    /// Indices (into `items()`) of the rows matching the filter.
    pub fn visible_indices(&self) -> Vec<usize> {
        let items = self.items();
        let q = self
            .filter
            .as_deref()
            .map(str::to_lowercase)
            .filter(|q| !q.is_empty());
        let Some(q) = q else {
            return (0..items.len())
                .filter(|&i| !items[i].hidden_unfiltered)
                .collect();
        };
        items
            .iter()
            .enumerate()
            .filter(|(_, it)| {
                it.label.to_lowercase().contains(&q)
                    || it
                        .value
                        .as_deref()
                        .is_some_and(|v| v.to_lowercase().contains(&q))
                    || it
                        .search
                        .as_deref()
                        .is_some_and(|v| v.to_lowercase().contains(&q))
            })
            .map(|(i, _)| i)
            .collect()
    }

    /// Rows currently shown (after filtering).
    pub fn visible_items(&self) -> Vec<&PopupItem> {
        let items = self.items();
        self.visible_indices()
            .into_iter()
            .map(|i| &items[i])
            .collect()
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    /// Current submenu path and selection, to restore after a rebuild.
    pub fn position(&self) -> (Vec<usize>, usize) {
        (self.path.clone(), self.selected)
    }

    /// Re-enters a saved position; falls back to the top level when it no longer fits.
    pub fn restore(&mut self, path: Vec<usize>, selected: usize) {
        self.path.clear();
        self.selected = 0;
        for i in path {
            if matches!(
                self.items().get(i).map(|it| &it.kind),
                Some(ItemKind::Submenu(c)) if !c.is_empty()
            ) {
                self.path.push(i);
            } else {
                return;
            }
        }
        self.selected = selected.min(self.items().len().saturating_sub(1));
    }

    #[cfg(test)]
    pub fn depth(&self) -> usize {
        self.path.len()
    }

    pub fn items(&self) -> &[PopupItem] {
        let mut items = &self.root;
        for &i in &self.path {
            match items.get(i).map(|it| &it.kind) {
                Some(ItemKind::Submenu(children)) => items = children,
                _ => break,
            }
        }
        items
    }

    fn items_mut(&mut self) -> &mut Vec<PopupItem> {
        let mut items = &mut self.root;
        for &i in &self.path {
            match items.get_mut(i).map(|it| &mut it.kind) {
                Some(ItemKind::Submenu(children)) => items = children,
                _ => unreachable!("popup path points at a non-submenu"),
            }
        }
        items
    }

    /// Title of the current level (the opened submenu's label, or the popup title).
    pub fn current_title(&self) -> String {
        if let Some(l) = self.level_header() {
            return l.title.clone();
        }
        let mut items = &self.root;
        let mut title = self.title.clone();
        for &i in &self.path {
            if let Some(it) = items.get(i) {
                title = it.label.clone();
                if let ItemKind::Submenu(c) = &it.kind {
                    items = c;
                }
            }
        }
        title
    }

    fn open_or_run(&mut self, toggle_only: bool) -> PopupOutcome {
        let Some(&idx) = self.visible_indices().get(self.selected) else {
            return PopupOutcome::None;
        };
        let Some(item) = self.items().get(idx) else {
            return PopupOutcome::None;
        };
        match &item.kind {
            ItemKind::Submenu(children) if !toggle_only => {
                if children.is_empty() {
                    return PopupOutcome::None;
                }
                self.path.push(idx);
                self.selected = 0;
                PopupOutcome::None
            }
            ItemKind::Action(id) if !toggle_only => PopupOutcome::Run(id.clone()),
            ItemKind::Toggle { .. } => {
                let it = &mut self.items_mut()[idx];
                if let ItemKind::Toggle { id, on } = &mut it.kind {
                    *on = !*on;
                    return PopupOutcome::Toggled(id.clone(), *on);
                }
                PopupOutcome::None
            }
            _ => PopupOutcome::None,
        }
    }

    fn open_submenu(&mut self) -> PopupOutcome {
        let idx = self.visible_indices().get(self.selected).copied();
        if matches!(
            idx.and_then(|i| self.items().get(i)).map(|i| &i.kind),
            Some(ItemKind::Submenu(_))
        ) {
            self.open_or_run(false)
        } else {
            PopupOutcome::None
        }
    }

    fn back(&mut self) -> PopupOutcome {
        match self.path.pop() {
            Some(i) => {
                self.selected = i;
                PopupOutcome::None
            }
            None => PopupOutcome::Close,
        }
    }

    fn handle_filter_key(&mut self, key: KeyEvent) -> PopupOutcome {
        let len = self.visible_indices().len();
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Down => self.selected = (self.selected + 1).min(len.saturating_sub(1)),
            KeyCode::Up => self.selected = self.selected.saturating_sub(1),
            KeyCode::Char('n') if ctrl => {
                self.selected = (self.selected + 1).min(len.saturating_sub(1))
            }
            KeyCode::Char('p') if ctrl => self.selected = self.selected.saturating_sub(1),
            KeyCode::Enter => return self.open_or_run(false),
            KeyCode::Esc => return PopupOutcome::Close,
            KeyCode::Backspace => {
                if let Some(f) = self.filter.as_mut() {
                    f.pop();
                }
                self.selected = 0;
            }
            KeyCode::Char(c) if !ctrl && !key.modifiers.contains(KeyModifiers::ALT) => {
                if let Some(f) = self.filter.as_mut() {
                    f.push(c);
                }
                self.selected = 0;
            }
            _ => {}
        }
        PopupOutcome::None
    }

    pub fn handle_key(&mut self, key: KeyEvent) -> PopupOutcome {
        if self.filter.is_some() {
            return self.handle_filter_key(key);
        }
        let len = self.items().len();
        match key.code {
            KeyCode::Down | KeyCode::Char('j') => {
                if len > 0 {
                    self.selected = (self.selected + 1).min(len - 1);
                }
                PopupOutcome::None
            }
            KeyCode::Up | KeyCode::Char('k') => {
                self.selected = self.selected.saturating_sub(1);
                PopupOutcome::None
            }
            KeyCode::Enter => self.open_or_run(false),
            KeyCode::Right | KeyCode::Char('l') => self.open_submenu(),
            KeyCode::Char(' ') => self.open_or_run(true),
            KeyCode::Esc => self.back(),
            KeyCode::Left | KeyCode::Char('h') if !self.path.is_empty() => self.back(),
            _ => PopupOutcome::None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn k(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sample() -> Popup {
        Popup::new(
            "Options",
            vec![
                PopupItem {
                    label: "Effort".into(),
                    search: None,
                    hidden_unfiltered: false,
                    value: Some("high".into()),
                    kind: ItemKind::Submenu(vec![
                        PopupItem::action("low", "effort:low"),
                        PopupItem::action("high", "effort:high"),
                    ]),
                },
                PopupItem {
                    label: "Skills".into(),
                    search: None,
                    hidden_unfiltered: false,
                    value: None,
                    kind: ItemKind::Toggle {
                        id: "skills".into(),
                        on: true,
                    },
                },
                PopupItem::action("Run", "run"),
            ],
        )
    }

    #[test]
    fn moves_clamped_and_runs_action() {
        let mut p = sample();
        assert_eq!(p.handle_key(k(KeyCode::Up)), PopupOutcome::None);
        assert_eq!(p.selected, 0);
        p.handle_key(k(KeyCode::Char('j')));
        p.handle_key(k(KeyCode::Down));
        p.handle_key(k(KeyCode::Down));
        assert_eq!(p.selected, 2);
        assert_eq!(
            p.handle_key(k(KeyCode::Enter)),
            PopupOutcome::Run("run".into())
        );
    }

    #[test]
    fn nests_and_goes_back_restoring_selection() {
        let mut p = sample();
        assert_eq!(p.handle_key(k(KeyCode::Right)), PopupOutcome::None);
        assert_eq!(p.depth(), 1);
        // Right on a leaf neither runs nor opens anything
        assert_eq!(p.handle_key(k(KeyCode::Right)), PopupOutcome::None);
        assert_eq!(p.depth(), 1);
        assert_eq!(p.current_title(), "Effort");
        assert_eq!(p.items().len(), 2);
        p.handle_key(k(KeyCode::Down));
        assert_eq!(
            p.handle_key(k(KeyCode::Enter)),
            PopupOutcome::Run("effort:high".into())
        );
        assert_eq!(p.handle_key(k(KeyCode::Left)), PopupOutcome::None);
        assert_eq!(p.depth(), 0);
        assert_eq!(p.selected, 0);
        // Left at the root does not close; Esc does
        assert_eq!(p.handle_key(k(KeyCode::Left)), PopupOutcome::None);
        assert_eq!(p.handle_key(k(KeyCode::Esc)), PopupOutcome::Close);
    }

    #[test]
    fn space_toggles_only_toggle_items() {
        let mut p = sample();
        assert_eq!(p.handle_key(k(KeyCode::Char(' '))), PopupOutcome::None);
        assert_eq!(p.depth(), 0);
        p.handle_key(k(KeyCode::Down));
        assert_eq!(
            p.handle_key(k(KeyCode::Char(' '))),
            PopupOutcome::Toggled("skills".into(), false)
        );
        assert_eq!(
            p.handle_key(k(KeyCode::Enter)),
            PopupOutcome::Toggled("skills".into(), true)
        );
    }

    #[test]
    fn position_restores_into_rebuilt_popup_with_fallbacks() {
        let build = |sub_len: usize| {
            Popup::new(
                "T",
                vec![
                    PopupItem::action("a", "a"),
                    PopupItem {
                        label: "S".into(),
                        search: None,
                        hidden_unfiltered: false,
                        value: None,
                        kind: ItemKind::Submenu(
                            (0..sub_len)
                                .map(|i| PopupItem::action(format!("c{i}"), format!("c{i}")))
                                .collect(),
                        ),
                    },
                ],
            )
        };
        let mut p = build(3);
        p.handle_key(k(KeyCode::Down));
        p.handle_key(k(KeyCode::Enter));
        p.handle_key(k(KeyCode::Down));
        p.handle_key(k(KeyCode::Down));
        let (path, sel) = p.position();
        assert_eq!((path.clone(), sel), (vec![1], 2));
        // Same shape: depth and selection come back.
        let mut q = build(3);
        q.restore(path.clone(), sel);
        assert_eq!((q.depth(), q.selected), (1, 2));
        // Shorter submenu: selection is clamped.
        let mut q = build(2);
        q.restore(path.clone(), sel);
        assert_eq!((q.depth(), q.selected), (1, 1));
        // Submenu became empty: falls back to the top level.
        let mut q = build(0);
        q.restore(path, sel);
        assert_eq!((q.depth(), q.selected), (0, 0));
        // Invalid path index also falls back.
        let mut q = build(3);
        q.restore(vec![0], 5);
        assert_eq!((q.depth(), q.selected), (0, 0));
    }

    #[test]
    fn filter_matches_label_and_value_case_insensitively() {
        let mut p = Popup::new(
            "Chats",
            vec![
                PopupItem::action("Fix bug", "a").with_value("claude · alpha"),
                PopupItem::action("Write docs", "b").with_value("codex · beta"),
            ],
        )
        .with_filter();
        for c in "BETA".chars() {
            p.handle_key(k(KeyCode::Char(c)));
        }
        assert_eq!(p.visible_items().len(), 1);
        assert_eq!(
            p.handle_key(k(KeyCode::Enter)),
            PopupOutcome::Run("b".into())
        );
        p.handle_key(k(KeyCode::Backspace));
        p.handle_key(k(KeyCode::Backspace));
        p.handle_key(k(KeyCode::Backspace));
        p.handle_key(k(KeyCode::Backspace));
        assert_eq!(p.visible_items().len(), 2);
        // j/k are typeable, not navigation
        p.handle_key(k(KeyCode::Char('j')));
        assert_eq!(p.filter(), Some("j"));
        assert_eq!(p.handle_key(k(KeyCode::Esc)), PopupOutcome::Close);
    }
}
