mod app;
mod client;
mod clipboard;
mod config;
mod markdown;
mod protocol;
mod ui;

use crate::app::{App, AppAction};
use crate::client::{DaemonClient, StreamSignal};
use crate::config::{CliArgs, load_config, resolve_launch_cwd};
use anyhow::Result;
use clap::Parser;
use crossterm::event::{
    DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture, Event,
    EventStream,
};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};
use futures_util::StreamExt;
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use std::io;
use std::time::Duration;
use tokio::sync::mpsc;

#[tokio::main]
async fn main() -> Result<()> {
    let args = CliArgs::parse();
    let cfg = load_config(&args)?;
    let launch_cwd = resolve_launch_cwd(args.path.as_deref());
    let projects_root = cfg.projects_root.clone();
    let client = DaemonClient::new(&cfg)?;

    enable_raw_mode()?;
    let mut stdout = io::stdout();
    execute!(
        stdout,
        EnterAlternateScreen,
        EnableMouseCapture,
        EnableBracketedPaste
    )?;
    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend)?;

    let res = run_loop(&mut terminal, client, launch_cwd, projects_root).await;

    disable_raw_mode()?;
    execute!(
        terminal.backend_mut(),
        LeaveAlternateScreen,
        DisableMouseCapture,
        DisableBracketedPaste
    )?;
    terminal.show_cursor()?;

    res
}

async fn run_loop(
    terminal: &mut Terminal<CrosstermBackend<io::Stdout>>,
    client: DaemonClient,
    launch_cwd: String,
    projects_root: Option<String>,
) -> Result<()> {
    let (action_tx, mut action_rx) = mpsc::unbounded_channel::<AppAction>();
    let (stream_tx, mut stream_rx) = mpsc::unbounded_channel::<StreamSignal>();

    let mut app = App::new(client, action_tx, stream_tx, launch_cwd, projects_root);
    app.fetch_initial_data();

    let mut events = EventStream::new();
    let mut sys_tick = tokio::time::interval(Duration::from_secs(3));
    let mut conv_tick = tokio::time::interval(Duration::from_secs(8));
    let mut quota_tick = tokio::time::interval(Duration::from_secs(60));
    // Skip immediate first tick (initial fetch already dispatched)
    sys_tick.tick().await;
    conv_tick.tick().await;
    quota_tick.tick().await;

    let mut mouse_enabled = app.mouse_captured;

    loop {
        if app.mouse_captured != mouse_enabled {
            mouse_enabled = app.mouse_captured;
            if mouse_enabled {
                let _ = execute!(terminal.backend_mut(), EnableMouseCapture);
            } else {
                let _ = execute!(terminal.backend_mut(), DisableMouseCapture);
            }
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
                    _ => {}
                }
            }
            Some(action) = action_rx.recv() => {
                app.handle_action(action);
            }
            Some(sig) = stream_rx.recv() => {
                app.handle_stream_signal(sig);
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
