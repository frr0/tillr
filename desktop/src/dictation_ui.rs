//! Drawing for voice dictation: prompt bar states, notice and settings card.

use crate::dictation::{LEVEL_BARS, Phase, SUPPORTED, StopReason};
use crate::icons;
use crate::protocol::{
    SessionStatus, TranscriptionModel, TranscriptionState, UpdateTranscriptionConfigRequest,
};
use crate::state::{SettingsSection, TillrApp};
use crate::theme;
use crate::ui::{SETTINGS_CONTROL_HEIGHT, apply_flat_settings_radii, ext_tab, settings_button};
use egui::{
    Color32, CornerRadius, Margin, RichText, Sense, Stroke, StrokeKind, Ui, Vec2, pos2, vec2,
};
use std::time::Duration;

const LANGUAGES: [(&str, &str); 17] = [
    ("auto", "Auto-detect"),
    ("en", "English"),
    ("it", "Italian"),
    ("es", "Spanish"),
    ("fr", "French"),
    ("de", "German"),
    ("pt", "Portuguese"),
    ("nl", "Dutch"),
    ("pl", "Polish"),
    ("ru", "Russian"),
    ("uk", "Ukrainian"),
    ("tr", "Turkish"),
    ("ar", "Arabic"),
    ("hi", "Hindi"),
    ("zh", "Chinese"),
    ("ja", "Japanese"),
    ("ko", "Korean"),
];

fn named(resp: &egui::Response, label: &str) {
    let enabled = resp.enabled();
    resp.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, enabled, label));
}

fn square_button(ui: &mut Ui, label: &str, fill: Color32) -> (egui::Response, egui::Rect) {
    let (rect, resp) = ui.allocate_exact_size(Vec2::splat(34.0), Sense::click());
    named(&resp, label);
    if resp.hovered() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    ui.painter()
        .rect_filled(rect, CornerRadius::same(theme::RADIUS_PILL), fill);
    (resp, rect)
}

fn is_queue_mode(app: &TillrApp) -> bool {
    app.active_session
        .as_ref()
        .is_some_and(|s| s.status == SessionStatus::Running)
        || !app.queued_messages.is_empty()
}

pub(crate) fn can_auto_send_dictation(app: &TillrApp) -> bool {
    if !app.composer.trim().is_empty() || !app.pending_images.is_empty() || app.opening_session {
        return false;
    }
    if app.active_session.is_none() {
        app.pending_initial_message.is_none()
            && !app.native_launch_blocked()
            && !app.active_cwd().trim().is_empty()
    } else {
        true
    }
}

/// Keeps dictation in step with the app and sends or inserts a finished
/// transcription. Runs before the prompt is drawn.
pub(crate) fn tick(app: &mut TillrApp, ctx: &egui::Context, composer_id: egui::Id) {
    let minimized = ctx.input(|i| i.viewport().minimized) == Some(true);
    app.dictation_tick(minimized);
    if let Some(pending) = app.dictation.pending.take() {
        let should_send = pending.auto_send
            && pending.stop_reason == StopReason::Manual
            && !pending.text.trim().is_empty()
            && can_auto_send_dictation(app);
        if should_send {
            app.composer = pending.text.trim().to_string();
            app.send_composer();
            if !app.composer.is_empty() {
                let caret = app.composer.chars().count();
                crate::ui::set_composer_cursor(ctx, composer_id, caret);
                app.focus_composer = true;
            }
        } else {
            let cursor = crate::ui::composer_cursor(ctx, composer_id, &app.composer);
            let (composer, caret) =
                crate::dictation::insert_at_caret(&app.composer, cursor, &pending.text);
            app.composer = composer;
            crate::ui::set_composer_cursor(ctx, composer_id, caret);
            app.focus_composer = true;
        }
    }
    if app.dictation.is_active() {
        ctx.request_repaint_after(Duration::from_millis(100));
    }
}

pub(crate) fn draw_notice(app: &mut TillrApp, ui: &mut Ui) {
    let Some(notice) = app.dictation.notice.clone() else {
        return;
    };
    let (mut dismiss, mut open) = (false, false);
    egui::Frame::new()
        .fill(theme::BG_SUBTLE)
        .stroke(Stroke::new(1.0_f32, theme::BORDER))
        .corner_radius(CornerRadius::same(theme::RADIUS_BOX))
        .inner_margin(Margin::symmetric(12, 6))
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal_wrapped(|ui| {
                ui.label(
                    RichText::new(&notice.text)
                        .size(11.5)
                        .color(theme::TEXT_BODY),
                );
                if notice.open_settings {
                    open = ui.small_button("Open settings").clicked();
                }
                dismiss = ui.small_button("Dismiss").clicked();
            });
        });
    ui.add_space(6.0);
    if open {
        app.open_right_sidebar();
        app.open_settings_section(SettingsSection::Dictation);
    }
    if open || dismiss {
        app.dictation.notice = None;
    }
}

/// Mic button shown before the schedule button.
pub(crate) fn draw_mic_button(app: &mut TillrApp, ui: &mut Ui) {
    if !SUPPORTED {
        return;
    }
    let enabled = matches!(app.dictation.phase, Phase::Idle) && !app.opening_session;
    ui.add_enabled_ui(enabled, |ui| {
        let (rect, resp) = ui.allocate_exact_size(Vec2::splat(34.0), Sense::click());
        named(&resp, "Start voice dictation");
        let hovered = enabled && resp.hovered();
        if hovered {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        let p = ui.painter();
        p.rect_filled(
            rect,
            CornerRadius::same(theme::RADIUS_PILL),
            if hovered {
                theme::BORDER
            } else {
                theme::BG_ELEVATED
            },
        );
        p.rect_stroke(
            rect,
            CornerRadius::same(theme::RADIUS_PILL),
            Stroke::new(1.0_f32, theme::BORDER_STRONG),
            StrokeKind::Inside,
        );
        icons::paint_mic(
            p,
            rect.shrink(8.0),
            if hovered {
                theme::TEXT_PRIMARY
            } else {
                theme::TEXT_MUTED
            },
        );
        if resp.on_hover_text("Voice dictation").clicked() {
            app.start_dictation();
        }
    });
}

/// Replaces the prompt row while recording or transcribing. Returns false when idle.
pub(crate) fn draw_active_row(app: &mut TillrApp, ui: &mut Ui) -> bool {
    if !app.dictation.is_active() {
        return false;
    }
    let will_auto_send = app.dictation.recording_auto_send() && can_auto_send_dictation(app);
    let queue_mode = is_queue_mode(app);
    ui.spacing_mut().item_spacing.x = 8.0;
    let (mut stop, mut cancel) = (false, false);
    match &app.dictation.phase {
        Phase::Recording { capture, .. } => {
            let resp = icons::icon_button(
                ui,
                28.0,
                theme::BG_ELEVATED,
                "Cancel recording",
                icons::paint_close,
                theme::TEXT_MUTED,
                theme::TEXT_PRIMARY,
            );
            named(&resp, "Cancel recording");
            cancel = resp.clicked();

            let (dot, _) = ui.allocate_exact_size(vec2(10.0, 34.0), Sense::hover());
            ui.painter().circle_filled(dot.center(), 4.0, theme::RED);
            let secs = capture.started.elapsed().as_secs();
            ui.label(
                RichText::new(format!("{}:{:02}", secs / 60, secs % 60))
                    .size(13.0)
                    .monospace()
                    .color(theme::TEXT_PRIMARY),
            );
            draw_levels(ui, &capture.levels());

            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if will_auto_send {
                    let (label, fill, border, icon_color) = if queue_mode {
                        (
                            "Stop and queue",
                            theme::BG_ELEVATED,
                            Some(Stroke::new(1.0_f32, theme::BORDER)),
                            theme::TEXT_BODY,
                        )
                    } else {
                        ("Stop and send", theme::ACCENT, None, theme::BG_BASE)
                    };
                    let (rect, resp) = ui.allocate_exact_size(Vec2::splat(34.0), Sense::click());
                    named(&resp, label);
                    let hovered = resp.hovered();
                    if hovered {
                        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                    }
                    let fill = if hovered && !queue_mode {
                        theme::ACCENT_HOVER
                    } else {
                        fill
                    };
                    let p = ui.painter();
                    p.rect_filled(rect, CornerRadius::same(theme::RADIUS_PILL), fill);
                    if let Some(stroke) = border {
                        p.rect_stroke(
                            rect,
                            CornerRadius::same(theme::RADIUS_PILL),
                            stroke,
                            StrokeKind::Inside,
                        );
                    }
                    icons::paint_send_arrow(p, rect.shrink(8.0), icon_color);
                    stop = resp.on_hover_text(label).clicked();
                } else {
                    let (resp, rect) = square_button(ui, "Stop recording", theme::RED);
                    icons::paint_stop_square(ui.painter(), rect.shrink(9.0), theme::BG_BASE);
                    stop = resp
                        .on_hover_text("Stop recording and transcribe")
                        .clicked();
                }
            });
        }
        _ => {
            if icons::icon_button(
                ui,
                28.0,
                theme::BG_ELEVATED,
                "Attach image (Ctrl+V or drag & drop)",
                icons::paint_plus,
                theme::TEXT_MUTED,
                theme::TEXT_PRIMARY,
            )
            .clicked()
            {
                app.pick_images_dialog();
            }
            ui.label(
                RichText::new("Transcribing...")
                    .size(13.0)
                    .color(theme::TEXT_MUTED),
            );
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                let resp = ui.add(
                    egui::Button::new(RichText::new("Cancel").size(11.5).color(theme::TEXT_BODY))
                        .fill(theme::BG_ELEVATED)
                        .stroke(Stroke::new(1.0_f32, theme::BORDER))
                        .corner_radius(CornerRadius::same(theme::RADIUS_PILL))
                        .min_size(vec2(60.0, 32.0)),
                );
                named(&resp, "Cancel transcription");
                cancel = resp.clicked();
            });
        }
    }
    if cancel {
        app.dictation.cancel();
    } else if stop {
        app.stop_dictation();
    }
    if cancel || stop {
        ui.ctx().request_repaint();
    }
    true
}

fn draw_levels(ui: &mut Ui, levels: &[f32]) {
    let (rect, _) = ui.allocate_exact_size(vec2(LEVEL_BARS as f32 * 6.0, 34.0), Sense::hover());
    for i in 0..LEVEL_BARS {
        let level = (i + levels.len())
            .checked_sub(LEVEL_BARS)
            .map_or(0.0, |j| levels[j]);
        let h = 3.0 + level * 19.0;
        let x = rect.left() + i as f32 * 6.0;
        ui.painter().rect_filled(
            egui::Rect::from_min_max(
                pos2(x, rect.center().y - h * 0.5),
                pos2(x + 4.0, rect.center().y + h * 0.5),
            ),
            CornerRadius::same(theme::RADIUS_PILL),
            theme::ACCENT,
        );
    }
}

fn megabytes(bytes: u64) -> String {
    format!("{:.0} MB", bytes as f64 / 1_000_000.0)
}

fn action_button(ui: &mut Ui, enabled: bool, label: &str) -> bool {
    let resp = ui.add_enabled(
        enabled,
        settings_button(RichText::new(label).size(11.5).color(theme::TEXT_BODY))
            .min_size(vec2(52.0, SETTINGS_CONTROL_HEIGHT))
            .fill(theme::BG_ELEVATED),
    );
    if resp.hovered() && enabled {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp.clicked()
}

fn heading(ui: &mut Ui, text: &str) -> egui::Response {
    let resp = ui.label(
        RichText::new(text)
            .size(10.5)
            .strong()
            .color(theme::TEXT_MUTED),
    );
    ui.add_space(4.0);
    resp
}

fn checkbox(ui: &mut Ui, value: &mut bool, label: &str) -> egui::Response {
    let widgets = ui.visuals().widgets.clone();
    let w = &mut ui.visuals_mut().widgets;
    w.inactive.bg_stroke = Stroke::new(1.0_f32, theme::TEXT_DIM);
    for state in [&mut w.inactive, &mut w.hovered, &mut w.active] {
        state.bg_fill = theme::BG_BASE;
        state.corner_radius = CornerRadius::same(theme::RADIUS_CHECK);
    }
    let resp = ui.checkbox(value, label);
    ui.visuals_mut().widgets = widgets;
    if resp.hovered() && resp.enabled() {
        ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
    }
    resp
}

fn note(ui: &mut Ui, text: impl Into<String>, color: Color32) {
    ui.add(egui::Label::new(RichText::new(text).size(11.0).color(color)).wrap());
}

pub(crate) fn draw_settings_card(app: &mut TillrApp, ui: &mut Ui) {
    let settings = &app.dictation.settings;
    let downloading = settings
        .info
        .as_ref()
        .is_some_and(|i| i.state == TranscriptionState::Downloading);
    if downloading {
        if settings
            .last_fetch
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(1))
        {
            app.fetch_transcription();
        }
        ui.ctx().request_repaint_after(Duration::from_secs(1));
    }

    let (mut install, mut remove, mut retry) = (false, false, false);
    let mut update = UpdateTranscriptionConfigRequest::default();
    ui.scope(|ui| {
        apply_flat_settings_radii(ui);
        ui.set_width(ui.available_width());
        ui.label(
            RichText::new("Voice dictation")
                .size(13.0)
                .strong()
                .color(theme::TEXT_PRIMARY),
        );
        note(
            ui,
            "Speak your message with a local speech model",
            theme::TEXT_DIM,
        );
        ui.add_space(10.0);
        let settings = &app.dictation.settings;
        let enabled = !settings.saving;
        let Some(info) = settings.info.as_ref() else {
            match &settings.error {
                Some(e) => {
                    note(ui, format!("Could not load: {e}"), theme::TEXT_MUTED);
                    retry = action_button(ui, !settings.loading, "Retry");
                }
                None => note(ui, "Loading…", theme::TEXT_MUTED),
            }
            return;
        };
        let state = match info.state {
            TranscriptionState::Unsupported => "Not supported on the daemon's platform",
            TranscriptionState::NotInstalled => "Not installed",
            TranscriptionState::Downloading => "Downloading…",
            TranscriptionState::Ready => "Ready",
            TranscriptionState::Failed => "Download failed",
            TranscriptionState::Unknown => "Unknown state",
        };
        note(ui, state, theme::TEXT_BODY);
        ui.add_space(6.0);
        match info.state {
            TranscriptionState::NotInstalled | TranscriptionState::Failed => {
                let label = format!("Download ({})", megabytes(info.download_bytes));
                install = action_button(ui, enabled, &label);
            }
            TranscriptionState::Downloading => {
                let done = info.downloaded_bytes as f32 / info.download_bytes.max(1) as f32;
                ui.add(egui::ProgressBar::new(done.clamp(0.0, 1.0)).desired_height(6.0));
                note(
                    ui,
                    format!(
                        "{} of {}",
                        megabytes(info.downloaded_bytes),
                        megabytes(info.download_bytes)
                    ),
                    theme::TEXT_DIM,
                );
                remove = action_button(ui, enabled, "Cancel download");
            }
            TranscriptionState::Ready => remove = action_button(ui, enabled, "Remove"),
            TranscriptionState::Unsupported | TranscriptionState::Unknown => {}
        }
        if let Some(e) = settings.error.as_ref().or(info.error.as_ref()) {
            ui.add_space(4.0);
            note(ui, e.clone(), theme::RED);
        }
        ui.add_space(10.0);
        ui.separator();
        ui.add_space(10.0);
        heading(ui, "MODEL");
        ui.horizontal_wrapped(|ui| {
            for (model, label) in [
                (TranscriptionModel::Base, "Base: faster"),
                (TranscriptionModel::Small, "Small: more accurate"),
            ] {
                let on = info.model == model;
                if ui
                    .add_enabled_ui(enabled, |ui| ext_tab(ui, label, on))
                    .inner
                {
                    update.model = Some(model);
                }
            }
        });
        ui.add_space(10.0);
        let label = heading(ui, "LANGUAGE");
        let current = LANGUAGES
            .iter()
            .find(|(code, _)| *code == info.language)
            .map_or(info.language.as_str(), |(_, name)| name);
        ui.add_enabled_ui(enabled, |ui| {
            theme::with_field_style(ui, |ui| {
                egui::ComboBox::from_id_salt("dictation_language")
                    .selected_text(current)
                    .width(180.0)
                    .show_ui(ui, |ui| {
                        theme::apply_row_style(ui);
                        for (code, name) in LANGUAGES {
                            if ui.selectable_label(info.language == code, name).clicked()
                                && info.language != code
                            {
                                update.language = Some(code.to_string());
                            }
                        }
                    })
                    .response
                    .labelled_by(label.id);
            });
        });
        ui.add_space(10.0);
        let mut auto_send = info.auto_send;
        if ui
            .add_enabled_ui(enabled, |ui| {
                checkbox(ui, &mut auto_send, "Send immediately after dictation")
            })
            .inner
            .changed()
        {
            update.auto_send = Some(auto_send);
        }
        note(
            ui,
            "Only sends when the draft is empty and you stop manually.",
            theme::TEXT_DIM,
        );
        ui.add_space(10.0);
        note(
            ui,
            "Audio is processed on the daemon's PC and deleted afterwards.",
            theme::TEXT_DIM,
        );
    });

    if install {
        app.install_transcription();
    } else if remove {
        app.remove_transcription();
    } else if retry {
        app.fetch_transcription();
    } else if update.model.is_some() || update.language.is_some() || update.auto_send.is_some() {
        app.update_transcription(update);
    }
}

#[cfg(test)]
mod tests;
