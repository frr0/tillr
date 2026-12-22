mod approval;
mod client;
mod clipboard;
mod commands;
mod config;
mod delegation;
mod icons;
mod markdown;
mod notify_claim;
mod protocol;
mod question;
mod rewind;
mod slash;
mod state;
mod terminal;
mod theme;
mod ui;
mod vim;

use crate::client::DaemonClient;
use crate::config::{CliArgs, load_config, resolve_launch_cwd};
use crate::state::HelmApp;
use anyhow::Result;
use clap::Parser;
use std::process::{Command, Stdio};

fn maybe_detach_from_terminal(foreground: bool) -> Result<bool> {
    if foreground {
        return Ok(false);
    }
    let exe = std::env::current_exe()?;
    let mut cmd = Command::new(exe);
    cmd.args(std::env::args_os().skip(1));
    cmd.arg("--foreground");
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()?;
    Ok(true)
}

fn main() -> Result<()> {
    let args = CliArgs::parse().with_legacy_env();
    let cfg = load_config(&args)?;
    if maybe_detach_from_terminal(args.foreground)? {
        return Ok(());
    }
    let launch_cwd = resolve_launch_cwd(args.path.as_deref());
    let projects_root = cfg.projects_root.clone();
    let client = DaemonClient::new(&cfg)?;

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let rt_handle = rt.handle().clone();

    let mut viewport = egui::ViewportBuilder::default()
        .with_title("Helm")
        .with_app_id("helm")
        .with_inner_size([1240.0, 820.0])
        .with_min_inner_size([720.0, 500.0]);
    if let Some(icon) = icons::app_icon_data() {
        viewport = viewport.with_icon(icon);
    }
    let native_options = eframe::NativeOptions {
        viewport,
        ..Default::default()
    };

    eframe::run_native(
        "Helm",
        native_options,
        Box::new(move |cc| {
            theme::apply_theme(&cc.egui_ctx);
            let mut app = HelmApp::new(
                rt_handle,
                client,
                launch_cwd,
                projects_root,
                Some(cc.egui_ctx.clone()),
            );
            app.start_background_pollers();
            Ok(Box::new(app))
        }),
    )
    .map_err(|e| anyhow::anyhow!("eframe error: {e}"))?;

    Ok(())
}
