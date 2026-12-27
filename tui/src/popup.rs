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
    /// A rule between list items and actions; never selected.
    Separator,
}

/// On/off mark of a row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mark {
    On,
    Off,
    /// No switch on this row.
    Fixed,
}

#[derive(Debug, Clone)]
pub struct PopupItem {
    pub label: String,
    /// Secondary text after the label.
    pub desc: Option<String>,
    /// Mark of a row that is not itself a `Toggle` (a submenu with a switch inside).
    pub mark: Option<Mark>,
    /// Optional right-hand value.
    pub value: Option<String>,
    pub kind: ItemKind,
    /// Extra text matched by the filter but not displayed.
    pub search: Option<String>,
    /// Only listed once a filter is typed (reachable by search, not by scrolling).
    pub hidden_unfiltered: bool,
    /// Extra footer hint while this row is selected in a shared panel.
    pub key_hint: Option<&'static str>,
}

impl PopupItem {
    pub fn new(label: impl Into<String>, kind: ItemKind) -> Self {
        Self {
            label: label.into(),
            desc: None,
            mark: None,
            value: None,
            kind,
            search: None,
            hidden_unfiltered: false,
            key_hint: None,
        }
    }

    pub fn action(label: impl Into<String>, id: impl Into<String>) -> Self {
        Self::new(label, ItemKind::Action(id.into()))
    }

    pub fn separator() -> Self {
        Self::new("", ItemKind::Separator)
    }

    pub fn with_desc(mut self, desc: impl Into<String>) -> Self {
        self.desc = Some(desc.into());
        self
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
    /// `/` opens a search on this popup (it then draws as a shared panel).
    slash_search: bool,
    /// Levels at or below this path carry this scope in their title.
    scope: Option<(Vec<usize>, String)>,
}

#[derive(Debug, Clone)]
struct LevelHeader {
    path: Vec<usize>,
    title: String,
    hint: String,
    /// View switcher shown above the rows.
    tabs: Vec<(String, bool)>,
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
            slash_search: false,
            scope: None,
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
            tabs: Vec::new(),
        });
        self
    }

    /// View switcher of the level header.
    pub fn with_tabs(mut self, tabs: Vec<(String, bool)>) -> Self {
        if let Some(l) = self.level.as_mut() {
            l.tabs = tabs;
        }
        self
    }

    pub fn current_tabs(&self) -> Option<&[(String, bool)]> {
        self.level_header()
            .map(|l| l.tabs.as_slice())
            .filter(|t| !t.is_empty())
    }

    pub fn with_scope(mut self, path: Vec<usize>, scope: impl Into<String>) -> Self {
        self.scope = Some((path, scope.into()));
        self
    }

    pub fn with_slash_search(mut self) -> Self {
        self.slash_search = true;
        self
    }

    pub fn has_slash_search(&self) -> bool {
        self.slash_search
    }

    /// Keeps the query typed into `old` when a popup is rebuilt; call after `restore`.
    pub fn keep_search_of(&mut self, old: &Popup) {
        if !old.slash_search || old.filter.is_none() || self.path != old.path {
            return;
        }
        self.filter.clone_from(&old.filter);
        // `old.selected` indexes the matches, which the rebuild may have shrunk.
        let matches = self.visible_indices().len();
        self.selected = old.selected.min(matches.saturating_sub(1));
        self.leave_separator();
    }

    /// An unfiltered list never rests on a separator.
    fn leave_separator(&mut self) {
        let rows = self.visible_indices();
        let on_separator = |at: usize| {
            rows.get(at)
                .is_some_and(|&i| matches!(self.items()[i].kind, ItemKind::Separator))
        };
        if on_separator(self.selected) {
            self.selected = self.selected.saturating_sub(1);
        }
    }

    /// The selected row, after filtering.
    pub fn selected_item(&self) -> Option<&PopupItem> {
        let idx = *self.visible_indices().get(self.selected)?;
        self.items().get(idx)
    }

    /// Key hints of a shared panel for the current level and mode.
    pub fn footer_hint(&self) -> String {
        if self.slash_search && self.filter.is_some() {
            let view = if self.current_tabs().is_some() {
                " · tab view"
            } else {
                ""
            };
            return format!("enter open · type to filter{view} · esc back");
        }
        let hint = self
            .current_hint()
            .unwrap_or("enter open · space toggle · / search · esc back");
        match self.selected_item().and_then(|i| i.key_hint) {
            Some(extra) => hint.replace("esc back", &format!("{extra} · esc back")),
            None => hint.to_string(),
        }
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
            .filter(|(_, it)| !matches!(it.kind, ItemKind::Separator))
            .filter(|(_, it)| {
                it.label.to_lowercase().contains(&q)
                    || it
                        .desc
                        .as_deref()
                        .is_some_and(|v| v.to_lowercase().contains(&q))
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
        if self.slash_search {
            self.filter = None;
        }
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
        self.selected = selected.min(self.visible_indices().len().saturating_sub(1));
        self.leave_separator();
    }

    /// Moves one row up or down, stepping over separators.
    fn step(&mut self, down: bool) {
        let rows = self.visible_indices();
        let mut next = self.selected;
        loop {
            next = if down {
                next + 1
            } else {
                match next.checked_sub(1) {
                    Some(n) => n,
                    None => return,
                }
            };
            let Some(&i) = rows.get(next) else {
                return;
            };
            if !matches!(self.items()[i].kind, ItemKind::Separator) {
                self.selected = next;
                return;
            }
        }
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
        match &self.scope {
            Some((path, scope)) if self.path.starts_with(path) => format!("{title} · {scope}"),
            _ => title,
        }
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
                if self.slash_search {
                    self.filter = None;
                }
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
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        match key.code {
            KeyCode::Down => self.step(true),
            KeyCode::Up => self.step(false),
            KeyCode::Char('n') if ctrl => self.step(true),
            KeyCode::Char('p') if ctrl => self.step(false),
            KeyCode::Enter => return self.open_or_run(false),
            KeyCode::Esc if self.slash_search => {
                // Leaves the search, not the popup, on the row that was selected.
                let current = self.visible_indices().get(self.selected).copied();
                self.filter = None;
                self.selected = current
                    .and_then(|c| self.visible_indices().iter().position(|&i| i == c))
                    .unwrap_or(0);
            }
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
        match key.code {
            KeyCode::Down | KeyCode::Char('j') => {
                self.step(true);
                PopupOutcome::None
            }
            KeyCode::Up | KeyCode::Char('k') => {
                self.step(false);
                PopupOutcome::None
            }
            KeyCode::Char('/') if self.slash_search => {
                self.filter = Some(String::new());
                self.selected = 0;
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
                    desc: None,
                    mark: None,
                    search: None,
                    hidden_unfiltered: false,
                    key_hint: None,
                    value: Some("high".into()),
                    kind: ItemKind::Submenu(vec![
                        PopupItem::action("low", "effort:low"),
                        PopupItem::action("high", "effort:high"),
                    ]),
                },
                PopupItem {
                    label: "Skills".into(),
                    desc: None,
                    mark: None,
                    search: None,
                    hidden_unfiltered: false,
                    key_hint: None,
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
    fn rebuild_with_fewer_matches_keeps_the_selection_valid() {
        let build = |values: [&str; 3]| {
            let mut items: Vec<PopupItem> = values
                .iter()
                .enumerate()
                .map(|(i, v)| PopupItem::action(format!("row{i}"), format!("r{i}")).with_value(*v))
                .collect();
            items.insert(2, PopupItem::separator());
            Popup::new("T", items).with_slash_search()
        };
        let mut old = build(["off", "off", "off"]);
        for code in [
            KeyCode::Char('/'),
            KeyCode::Char('o'),
            KeyCode::Char('f'),
            KeyCode::Char('f'),
            KeyCode::Down,
            KeyCode::Down,
        ] {
            old.handle_key(k(code));
        }
        for (values, label) in [
            // Nothing changed: same row.
            (["off", "off", "off"], "row2"),
            // Fewer matches than the selected index.
            (["off", "on", "on"], "row0"),
            (["off", "off", "on"], "row1"),
        ] {
            let mut new = build(values);
            let (path, sel) = old.position();
            new.restore(path, sel);
            new.keep_search_of(&old);
            assert_eq!(new.selected_item().map(|i| i.label.as_str()), Some(label));
        }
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
                        desc: None,
                        mark: None,
                        search: None,
                        hidden_unfiltered: false,
                        key_hint: None,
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
