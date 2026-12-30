mod approval;
mod browse;
mod browse_ui;
mod browser;
mod client;
mod clipboard;
mod commands;
mod config;
mod connection;
mod daemon_launcher;
mod delegation;
#[cfg(target_os = "linux")]
mod desktop_entry;
mod dictation;
mod dictation_ui;
mod effort;
mod extensions;
mod icons;
mod login_path;
mod markdown;
mod notify_claim;
mod protocol;
mod question;
mod remote_access;
mod rewind;
mod schedules;
mod schedules_ui;
mod side_agent;
mod slash;
mod state;
mod sys_notify;
mod terminal;
mod theme;
mod ui;
mod vim;

use crate::client::DaemonClient;
use crate::config::{CliArgs, effective_config_path, load_config, resolve_launch_cwd};
use crate::state::TillrApp;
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
    if !args.foreground {
        login_path::import_if_gui_launch();
    }
    let settings = connection::ClientSettings::load();
    let source = connection::resolve_source(args.url.as_deref(), args.config.is_some(), &settings);
    let autostart = remote_access::AutostartParams {
        url_given: args.url.is_some(),
        no_autostart: args.no_autostart,
        config_explicit: args.config.is_some(),
        config_path: effective_config_path(&args),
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
                effective_config_path(&args).as_deref(),
            )?;
            let mut cfg = load_config(&args)?;
            if let Some(url) = local_url {
                cfg.base_url = url;
            }
            cfg
        }
    };
    if maybe_detach_from_terminal(args.foreground)? {
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    desktop_entry::register();
    let launch_cwd = resolve_launch_cwd(args.path.as_deref());
    let projects_root = cfg.projects_root.clone();
    let client = DaemonClient::new(&cfg)?;

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let rt_handle = rt.handle().clone();
    let version_warning = rt
        // The timeout must be created inside the runtime: constructing it
        // outside panics with "no reactor running".
        .block_on(async {
            tokio::time::timeout(std::time::Duration::from_secs(2), client.health()).await
        })
        .ok()
        .and_then(Result::ok)
        .and_then(|h| daemon_launcher::version_warning(env!("CARGO_PKG_VERSION"), &h.version));
    if let Some(w) = &version_warning {
        eprintln!("warning: {w}");
    }

    let mut viewport = egui::ViewportBuilder::default()
        .with_title("tillr")
        .with_app_id("tillr")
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
        "tillr",
        native_options,
        Box::new(move |cc| {
            theme::apply_theme(&cc.egui_ctx);
            let mut app = TillrApp::new(
                rt_handle,
                client,
                launch_cwd,
                projects_root,
                Some(cc.egui_ctx.clone()),
            );
            app.autostart = Some(autostart);
            app.connection = connection::ConnectionUi::new(settings, source);
            app.start_background_pollers();
            if let Some(w) = version_warning {
                app.status_text = w;
            }
            Ok(Box::new(app))
        }),
    )
    .map_err(|e| anyhow::anyhow!("eframe error: {e}"))?;

    Ok(())
}
