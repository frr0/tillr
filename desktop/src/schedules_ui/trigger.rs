//! Trigger sub-page of the schedule form.

use super::widgets::{
    INPUT_FONT, bucket_brand_color, combo, field, form_label, group, muted_hint, notice_banner,
    pointer_on_hover, row, secondary_button, text_row, toggle_row,
};
use crate::schedules::{
    ActionKind, CRON_PRESETS, INTERVAL_PRESETS, IntervalUnit, KNOWN_QUOTA_BUCKETS,
    QUOTA_PACED_EFFORT_OPTIONS, QuotaPacedBucketRow, QuotaPacedWindowRow, ScheduleForm,
    ScheduleNav, TriggerKind, add_minutes_local_input, is_agy_bucket, quota_bucket_label,
    tomorrow_at_local_input,
};
use crate::ui::{SETTINGS_CONTROL_HEIGHT, draw_collapsible_header, draw_toggle_switch};
use crate::{icons, theme};
use chrono::Local;
use egui::{Align, ComboBox, Layout, RichText, Sense, TextEdit, Ui, vec2};

const ORCH_PACED_NOTE: &str = "Orch uses the worker configured in the repository; quota pacing only decides when to start it.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TriggerType {
    QuotaReset,
    OneShot,
    Recurring,
    QuotaPaced,
}

/// Full-width list row with a check on the selected entry.
fn check_row(ui: &mut Ui, label: &str, selected: bool) -> bool {
    let (rect, resp) = ui.allocate_exact_size(
        vec2(ui.available_width(), SETTINGS_CONTROL_HEIGHT + 4.0),
        Sense::click(),
    );
    if selected || resp.hovered() {
        ui.painter().rect_filled(
            rect,
            egui::CornerRadius::same(theme::RADIUS_FIELD),
            theme::row_fill(selected, resp.hovered()),
        );
    }
    ui.painter().text(
        rect.left_center() + vec2(8.0, 0.0),
        egui::Align2::LEFT_CENTER,
        label,
        egui::FontId::proportional(INPUT_FONT),
        theme::TEXT_PRIMARY,
    );
    if selected {
        let icon =
            egui::Rect::from_center_size(rect.right_center() - vec2(14.0, 0.0), vec2(12.0, 12.0));
        icons::paint_check(ui.painter(), icon, theme::ACCENT);
    }
    resp.widget_info(|| {
        egui::WidgetInfo::selected(egui::WidgetType::RadioButton, true, selected, label)
    });
    pointer_on_hover(ui, resp).clicked()
}

pub(super) fn draw_trigger_page(
    ui: &mut Ui,
    f: &mut ScheduleForm,
    nav: &mut ScheduleNav,
    error: Option<&str>,
) {
    let current = match f.trigger_kind {
        TriggerKind::QuotaReady => TriggerType::QuotaReset,
        TriggerKind::At => TriggerType::OneShot,
        TriggerKind::Interval | TriggerKind::Cron => TriggerType::Recurring,
        TriggerKind::QuotaPaced => TriggerType::QuotaPaced,
    };
    group(ui, "Trigger type", true);
    for (value, label) in [
        (TriggerType::QuotaReset, "Quota reset"),
        (TriggerType::OneShot, "One-shot"),
        (TriggerType::Recurring, "Recurring"),
        (TriggerType::QuotaPaced, "Quota paced"),
    ] {
        if check_row(ui, label, current == value) && current != value {
            f.set_trigger_kind(match value {
                TriggerType::QuotaReset => TriggerKind::QuotaReady,
                TriggerType::OneShot => TriggerKind::At,
                TriggerType::Recurring => TriggerKind::Interval,
                TriggerType::QuotaPaced => TriggerKind::QuotaPaced,
            });
        }
    }

    match f.trigger_kind {
        TriggerKind::QuotaReady => draw_quota_reset(ui, f),
        TriggerKind::At => draw_one_shot(ui, f),
        TriggerKind::Interval | TriggerKind::Cron => draw_recurring(ui, f),
        TriggerKind::QuotaPaced => draw_quota_paced(ui, f, nav, error),
    }
}

fn draw_quota_reset(ui: &mut Ui, f: &mut ScheduleForm) {
    group(ui, "Quota", false);
    row(ui, "Quota bucket", |ui| {
        combo(
            ui,
            ComboBox::from_id_salt("schedule_quota_bucket")
                .selected_text(quota_bucket_label(&f.quota_bucket))
                .width(220.0),
            |ui| {
                for bucket in KNOWN_QUOTA_BUCKETS {
                    ui.selectable_value(
                        &mut f.quota_bucket,
                        bucket.to_string(),
                        quota_bucket_label(bucket),
                    );
                }
            },
        );
    });
    row(ui, "Minimum 5h quota remaining (%)", |ui| {
        ui.add(theme::Field(
            field(TextEdit::singleline(&mut f.min_five_hour_pct)).desired_width(64.0),
        ));
    });
    toggle_row(
        ui,
        "Require weekly quota available",
        &mut f.require_weekly_available,
    );
    toggle_row(ui, "Wait for reset", &mut f.wait_for_reset);
}

fn draw_one_shot(ui: &mut Ui, f: &mut ScheduleForm) {
    group(ui, "When", false);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        if secondary_button(ui, "+30m", theme::TEXT_BODY, true).clicked() {
            f.at_input = add_minutes_local_input(30, Local::now());
        }
        if secondary_button(ui, "+2h", theme::TEXT_BODY, true).clicked() {
            f.at_input = add_minutes_local_input(120, Local::now());
        }
        if secondary_button(ui, "Tomorrow 09:00", theme::TEXT_BODY, true).clicked() {
            f.at_input = tomorrow_at_local_input(9, 0, Local::now());
        }
    });
    ui.add_space(4.0);
    text_row(
        ui,
        "Date & time",
        &mut f.at_input,
        "YYYY-MM-DDTHH:MM (local) or RFC 3339",
    );
}

fn draw_recurring(ui: &mut Ui, f: &mut ScheduleForm) {
    group(ui, "Repeat", false);
    let mut cron = f.trigger_kind == TriggerKind::Cron;
    toggle_row(ui, "Cron expression", &mut cron);
    let kind = if cron {
        TriggerKind::Cron
    } else {
        TriggerKind::Interval
    };
    if kind != f.trigger_kind {
        f.set_trigger_kind(kind);
    }
    ui.add_space(6.0);
    if f.trigger_kind == TriggerKind::Interval {
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            for (label, mins) in INTERVAL_PRESETS {
                if secondary_button(ui, label, theme::TEXT_BODY, true).clicked() {
                    if mins >= 60 && mins.is_multiple_of(60) {
                        f.interval_value = (mins / 60).to_string();
                        f.interval_unit = IntervalUnit::Hours;
                    } else {
                        f.interval_value = mins.to_string();
                        f.interval_unit = IntervalUnit::Minutes;
                    }
                }
            }
        });
        ui.add_space(4.0);
        row(ui, "Every", |ui| {
            combo(
                ui,
                ComboBox::from_id_salt("schedule_interval_unit")
                    .selected_text(f.interval_unit.label()),
                |ui| {
                    for unit in [IntervalUnit::Minutes, IntervalUnit::Hours] {
                        ui.selectable_value(&mut f.interval_unit, unit, unit.label());
                    }
                },
            );
            ui.add(theme::Field(
                field(TextEdit::singleline(&mut f.interval_value)).desired_width(72.0),
            ));
        });
    } else {
        ui.horizontal_wrapped(|ui| {
            ui.spacing_mut().item_spacing.x = 6.0;
            for (label, expr) in CRON_PRESETS {
                if secondary_button(ui, label, theme::TEXT_BODY, true).clicked() {
                    f.cron_expression = expr.to_string();
                }
            }
        });
        ui.add_space(4.0);
        text_row(
            ui,
            "Cron expression (5 fields)",
            &mut f.cron_expression,
            "0 9 * * 1-5",
        );
        text_row(
            ui,
            "Timezone (IANA, optional)",
            &mut f.cron_timezone,
            "UTC / Europe/Rome",
        );
    }
}

fn draw_quota_paced(ui: &mut Ui, f: &mut ScheduleForm, nav: &mut ScheduleNav, error: Option<&str>) {
    group(ui, "Buckets", false);
    if f.action_kind == ActionKind::Orch {
        notice_banner(ui, ORCH_PACED_NOTE, theme::TEXT_MUTED);
    } else {
        for bucket in &mut f.paced_buckets {
            // An invalid value must stay reachable even on a disabled bucket.
            let invalid = error.is_some_and(|e| {
                e.contains(&format!("for {}", bucket.bucket))
                    || e.contains(&format!("\"{}\"", bucket.bucket))
            });
            draw_bucket(ui, bucket, invalid);
        }
    }

    group(ui, "Time windows", false);
    text_row(
        ui,
        "Timezone (IANA, optional)",
        &mut f.paced_timezone,
        "Europe/Rome / UTC",
    );
    if f.paced_windows.is_empty() {
        ui.label(
            RichText::new("No windows configured (uses default 15% 5h floor).")
                .size(11.0)
                .color(theme::TEXT_DIM),
        );
    }
    let mut remove = None;
    for (idx, w) in f.paced_windows.iter_mut().enumerate() {
        let open = nav.open_window == Some(w.id);
        ui.push_id(w.id, |ui| {
            if draw_collapsible_header(ui, &window_summary(idx, w), open) {
                nav.open_window = (!open).then_some(w.id);
            }
            if open && draw_window_fields(ui, w) {
                remove = Some(idx);
            }
        });
    }
    if let Some(idx) = remove {
        f.paced_windows.remove(idx);
    }
    ui.add_space(4.0);
    ui.horizontal_wrapped(|ui| {
        ui.spacing_mut().item_spacing.x = 6.0;
        if secondary_button(ui, "Add window", theme::TEXT_BODY, true).clicked() {
            let window = QuotaPacedWindowRow::new_blank();
            nav.open_window = Some(window.id);
            f.paced_windows.push(window);
        }
        if secondary_button(ui, "Day/Night preset", theme::TEXT_BODY, true).clicked() {
            f.apply_day_night_preset();
        }
    });

    ui.add_space(10.0);
    crate::ui::ext_separator(ui);
    ui.add_space(8.0);
    if draw_collapsible_header(ui, "Limits", nav.limits_open) {
        nav.limits_open = !nav.limits_open;
    }
    if nav.limits_open {
        ui.add_space(4.0);
        for (label, value) in [
            ("Min duration (min)", &mut f.paced_min_duration_min),
            ("Max duration (min)", &mut f.paced_max_duration_min),
            ("Grace period (min)", &mut f.paced_grace_period_min),
            ("Max concurrent", &mut f.paced_max_concurrent_global),
        ] {
            row(ui, label, |ui| {
                ui.add(theme::Field(
                    field(TextEdit::singleline(value)).desired_width(64.0),
                ));
            });
        }
    }
}

/// Bucket row with its switch; the settings show up while the bucket is enabled.
pub(super) fn draw_bucket(ui: &mut Ui, bucket: &mut QuotaPacedBucketRow, invalid: bool) {
    ui.push_id(bucket.bucket.clone(), |ui| {
        ui.horizontal(|ui| {
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if draw_toggle_switch(ui, bucket.enabled, &format!("Use {}", bucket.bucket))
                    .clicked()
                {
                    bucket.enabled = !bucket.enabled;
                }
                ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                    let brand = bucket_brand_color(&bucket.bucket);
                    let (dot, _) = ui.allocate_exact_size(vec2(8.0, 8.0), Sense::hover());
                    ui.painter().circle_filled(
                        dot.center(),
                        3.5,
                        if bucket.enabled {
                            brand
                        } else {
                            brand.gamma_multiply(0.4)
                        },
                    );
                    let name = RichText::new(&bucket.bucket).monospace().size(12.0).color(
                        if bucket.enabled {
                            theme::TEXT_PRIMARY
                        } else {
                            theme::TEXT_DIM
                        },
                    );
                    let resp = ui.add(egui::Label::new(name).truncate().sense(Sense::click()));
                    if pointer_on_hover(ui, resp).clicked() {
                        bucket.enabled = !bucket.enabled;
                    }
                });
            });
        });
        if !bucket.enabled && !invalid {
            return;
        }
        ui.indent("bucket_settings", |ui| {
            row(ui, "Priority", |ui| {
                ui.add(theme::Field(
                    field(TextEdit::singleline(&mut bucket.priority)).desired_width(64.0),
                ));
            });
            row(ui, "Model (optional)", |ui| {
                ui.add(theme::Field(
                    field(TextEdit::singleline(&mut bucket.model))
                        .hint_text(muted_hint("default"))
                        .desired_width(200.0),
                ));
            });
            row(ui, "Effort", |ui| {
                combo(
                    ui,
                    ComboBox::from_id_salt(("paced_bucket_effort", &bucket.bucket))
                        .selected_text(paced_effort_label(bucket.effort.as_deref()))
                        .width(100.0),
                    |ui| {
                        ui.selectable_value(&mut bucket.effort, None, "Auto");
                        for (val, label) in QUOTA_PACED_EFFORT_OPTIONS {
                            ui.selectable_value(&mut bucket.effort, Some(val.to_string()), label);
                        }
                    },
                );
            });
            row(ui, "Max concurrent", |ui| {
                if is_agy_bucket(&bucket.bucket) {
                    form_label(ui, "1 (shared)");
                } else {
                    ui.add(theme::Field(
                        field(TextEdit::singleline(&mut bucket.max_concurrent)).desired_width(64.0),
                    ));
                }
            });
        });
    });
    ui.add_space(4.0);
}

fn paced_effort_label(effort: Option<&str>) -> &'static str {
    QUOTA_PACED_EFFORT_OPTIONS
        .iter()
        .find(|(val, _)| Some(*val) == effort)
        .map_or("Auto", |(_, label)| label)
}

fn window_summary(idx: usize, w: &QuotaPacedWindowRow) -> String {
    let name = w.name.trim();
    let name: String = if name.is_empty() {
        format!("Window {}", idx + 1)
    } else {
        name.chars().take(24).collect()
    };
    let clip = |v: &str| v.trim().chars().take(5).collect::<String>();
    format!(
        "{name} · {}–{} · ≥{}%",
        clip(&w.start_time),
        clip(&w.end_time),
        clip(&w.min_five_hour_pct)
    )
}

/// Editable fields of an expanded time window; returns true when it must be removed.
fn draw_window_fields(ui: &mut Ui, w: &mut QuotaPacedWindowRow) -> bool {
    let mut remove = false;
    ui.indent("window_fields", |ui| {
        text_row(ui, "Window name", &mut w.name, "Name");
        for (label, value, hint) in [
            ("Start", &mut w.start_time, "09:00"),
            ("End", &mut w.end_time, "20:00"),
            ("Min 5h %", &mut w.min_five_hour_pct, "20"),
        ] {
            row(ui, label, |ui| {
                ui.add(theme::Field(
                    field(TextEdit::singleline(value))
                        .hint_text(muted_hint(hint))
                        .desired_width(64.0),
                ));
            });
        }
        toggle_row(ui, "Allow run", &mut w.allow_run);
        toggle_row(ui, "Drain expiring", &mut w.allow_expiring_surplus);
        remove = secondary_button(ui, "Remove window", theme::RED, true).clicked();
    });
    remove
}
