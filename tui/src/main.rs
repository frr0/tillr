mod app;
mod client;
mod clipboard;
mod commands;
mod config;
mod connection;
mod daemon_launcher;
mod extensions;
mod handoff;
mod items;
mod markdown;
mod notify_claim;
mod popup;
mod protocol;
mod remote;
mod settings;
mod sys_notify;
mod theme;
mod ui;

use crate::app::{App, AppAction};
use crate::client::{DaemonClient, StreamSignal};
use crate::config::{
    CliArgs, default_state_path, effective_config_path, load_config, resolve_launch_cwd,
};
use crate::protocol::AgentType;
use anyhow::Result;
use clap::Parser;
use crossterm::cursor::SetCursorStyle;
use crossterm::event::{
    DisableBracketedPaste, DisableFocusChange, DisableMouseCapture, EnableBracketedPaste,
    EnableFocusChange, EnableMouseCapture, Event, EventStream, KeyboardEnhancementFlags,
    PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use futures_util::StreamExt;
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use std::io::{self, Write};
use std::time::Duration;
use tokio::sync::mpsc;

#[tokio::main]
async fn main() -> Result<()> {
    let args = CliArgs::parse().with_legacy_env();
    let config_path = effective_config_path(&args);
    let settings = default_state_path()
        .map(|p| connection::ClientSettings::load_from(&p))
        .unwrap_or_default();
    // --url/TILLR_URL > explicit --config/TILLR_CONFIG > saved remote > local daemon.
    let source = connection::resolve_source(args.url.as_deref(), args.config.is_some(), &settings);
    let autostart = remote::AutostartParams {
        url_given: args.url.is_some(),
        no_autostart: args.no_autostart,
        config_explicit: args.config.is_some(),
        config_path: config_path.clone(),
    };
    let cfg = match settings
        .remote_config()
        .filter(|_| source == connection::Source::Settings)
    {
        Some(cfg) => cfg,
        None => {
            let local_url = daemon_launcher::ensure_local_daemon(
                args.url.is_some(),
                args.no_autostart,
                args.config.is_some(),
                config_path.as_deref(),
            )?;
            let mut cfg = load_config(&args)?;
            if let Some(url) = local_url {
                cfg.base_url = url;
            }
            cfg
        }
    };
    let launch_cwd = resolve_launch_cwd(args.path.as_deref());
    let projects_root = cfg.projects_root.clone();
    let client = DaemonClient::new(&cfg)?;
    let version_warning = tokio::time::timeout(std::time::Duration::from_secs(2), client.health())
        .await
        .ok()
        .and_then(Result::ok)
        .and_then(|h| daemon_launcher::version_warning(env!("CARGO_PKG_VERSION"), &h.version));
    if let Some(w) = &version_warning {
        eprintln!("warning: {w}");
    }

    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(
        stdout,
        EnterAlternateScreen,
        EnableMouseCapture,
        EnableBracketedPaste,
        EnableFocusChange
    )?;
    // Lets terminals that support the kitty protocol report Shift+Enter distinctly.
    let keyboard_enhanced = crossterm::terminal::supports_keyboard_enhancement().unwrap_or(false);
    if keyboard_enhanced {
        execute!(
            stdout,
            PushKeyboardEnhancementFlags(KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES)
        )?;
    } else {
        // tmux and xterm ignore the kitty protocol but honour modifyOtherKeys; with tmux's
        // `extended-keys` on, Shift+Enter then arrives as CSI 13;2u instead of a bare CR.
        stdout.write_all(MODIFY_OTHER_KEYS_ON)?;
        stdout.flush()?;
    }
    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;

    let res = run_loop(
        &mut terminal,
        client,
        launch_cwd,
        projects_root,
        args.agent,
        version_warning,
        autostart,
        connection::ConnectionUi::new(settings, source),
    )
    .await;

    disable_raw_mode()?;
    if keyboard_enhanced {
        execute!(terminal.backend_mut(), PopKeyboardEnhancementFlags)?;
    } else {
        terminal.backend_mut().write_all(MODIFY_OTHER_KEYS_OFF)?;
    }
    execute!(
        terminal.backend_mut(),
        SetCursorStyle::DefaultUserShape,
        LeaveAlternateScreen,
        DisableMouseCapture,
        DisableBracketedPaste,
        DisableFocusChange
    )?;
    terminal.show_cursor()?;

    res
}

/// XTMODKEYS: modifyOtherKeys level 1 (only keys that are otherwise ambiguous), and its reset.
const MODIFY_OTHER_KEYS_ON: &[u8] = b"\x1b[>4;1m";
const MODIFY_OTHER_KEYS_OFF: &[u8] = b"\x1b[>4m";

fn create_anim_interval() -> tokio::time::Interval {
    let mut anim_tick = tokio::time::interval(Duration::from_millis(80));
    anim_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    anim_tick
}

#[allow(clippy::too_many_arguments)]
async fn run_loop(
    terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    client: DaemonClient,
    launch_cwd: String,
    projects_root: Option<String>,
    agent_override: Option<AgentType>,
    version_warning: Option<String>,
    autostart: remote::AutostartParams,
    connection: connection::ConnectionUi,
) -> Result<()> {
    let (action_tx, mut action_rx) = mpsc::unbounded_channel::<AppAction>();
    let (stream_tx, mut stream_rx) = mpsc::unbounded_channel::<StreamSignal>();

    let launch_cwd_for_draft = launch_cwd.clone();
    let mut app = App::new(client, action_tx, stream_tx, launch_cwd, projects_root);
    app.set_state_path(default_state_path());
    app.autostart = Some(autostart);
    app.connection = connection;
    // Launch always opens a fresh draft in the launch folder; existing chats live in /chats.
    let agent = agent_override.unwrap_or(app.last_agent);
    app.start_draft(agent, launch_cwd_for_draft, None);
    app.fetch_initial_data();
    if let Some(w) = version_warning {
        app.status_banner = w;
    }

    let mut events = EventStream::new();
    let mut sys_tick = tokio::time::interval(Duration::from_secs(3));
    let mut conv_tick = tokio::time::interval(Duration::from_secs(8));
    let mut quota_tick = tokio::time::interval(Duration::from_secs(60));
    let mut anim_tick = create_anim_interval();
    // Skip immediate first tick (initial fetch already dispatched)
    sys_tick.tick().await;
    conv_tick.tick().await;
    quota_tick.tick().await;
    anim_tick.tick().await;

    let mut mouse_enabled = true;
    let mut cursor_is_bar: Option<bool> = None;

    loop {
        let want_mouse =
            crate::app::effective_mouse_capture(app.mouse_captured, app.composer_insert_active());
        if want_mouse != mouse_enabled {
            mouse_enabled = want_mouse;
            if mouse_enabled {
                let _ = execute!(terminal.backend_mut(), EnableMouseCapture);
            } else {
                let _ = execute!(terminal.backend_mut(), DisableMouseCapture);
            }
        }

        let want_bar = app.focus == crate::app::Focus::Composer
            && app.composer_mode == crate::app::ComposerMode::Insert
            && app.modal.is_none();
        if cursor_is_bar != Some(want_bar) {
            cursor_is_bar = Some(want_bar);
            let style = if want_bar {
                SetCursorStyle::SteadyBar
            } else {
                SetCursorStyle::SteadyBlock
            };
            let _ = execute!(terminal.backend_mut(), style);
        }

        terminal.draw(|frame| ui::draw(frame, &mut app))?;

        if app.should_quit {
            break;
        }

        tokio::select! {
            Some(Ok(ev)) = events.next() => {
                match ev {
                    Event::Key(key) => app.handle_key(key),
                    Event::Mouse(mouse) => app.handle_mouse(mouse),
                    Event::Paste(text) => app.handle_paste(text),
                    Event::FocusGained => app.set_terminal_focused(true),
                    Event::FocusLost => app.set_terminal_focused(false),
                    _ => {}
                }
            }
            Some(action) = action_rx.recv() => {
                app.handle_action(action);
                // A connection swap replaced the channels: late messages of the old one are dropped.
                if let Some((a, s)) = app.take_new_receivers() {
                    action_rx = a;
                    stream_rx = s;
                }
            }
            Some(sig) = stream_rx.recv() => {
                app.handle_stream_signal(sig);
            }
            _ = anim_tick.tick(), if app.is_animating() => {
                app.spinner_tick = app.spinner_tick.wrapping_add(1);
            }
            _ = sys_tick.tick() => {
                app.fetch_system();
            }
            _ = conv_tick.tick() => {
                app.fetch_conversations();
            }
            _ = quota_tick.tick() => {
                app.fetch_quota(false);
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::MissedTickBehavior;

    #[tokio::test]
    async fn anim_interval_skips_missed_ticks_without_bursting() {
        let mut anim_tick = create_anim_interval();
        assert_eq!(anim_tick.missed_tick_behavior(), MissedTickBehavior::Skip);

        // Consume initial immediate tick like run_loop does.
        anim_tick.tick().await;

        // Simulate an idle pause spanning multiple 80ms intervals.
        tokio::time::sleep(Duration::from_millis(260)).await;

        // First tick after pause resolves immediately...
        let first = tokio::time::timeout(Duration::from_millis(20), anim_tick.tick()).await;
        assert!(first.is_ok(), "first tick after idle pause should fire");

        // ...and must NOT burst catch-up ticks for the skipped intervals.
        let second = tokio::time::timeout(Duration::from_millis(20), anim_tick.tick()).await;
        assert!(
            second.is_err(),
            "second tick must wait for the next interval instead of bursting"
        );
    }
}
