use crate::icons;
use crate::theme;
use egui::text::LayoutJob;
use egui::{Color32, CornerRadius, FontFamily, FontId, Frame, Margin, RichText, Stroke, TextFormat, Ui};

#[derive(Debug, Clone)]
enum MdBlock<'a> {
    Heading { level: usize, text: &'a str },
    Paragraph(String),
    BulletItem { indent: usize, text: &'a str },
    Quote(String),
    CodeBlock { lang: &'a str, code: String },
    Rule,
}

fn parse_blocks(md: &str) -> Vec<MdBlock<'_>> {
    let mut blocks = Vec::new();
    let mut in_code = false;
    let mut code_lang = "";
    let mut code_lines: Vec<&str> = Vec::new();
    let mut para_lines: Vec<&str> = Vec::new();

    let flush_para = |para_lines: &mut Vec<&str>, blocks: &mut Vec<MdBlock<'_>>| {
        if !para_lines.is_empty() {
            blocks.push(MdBlock::Paragraph(para_lines.join("\n")));
            para_lines.clear();
        }
    };

    for line in md.lines() {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("```") {
            if !in_code {
                flush_para(&mut para_lines, &mut blocks);
                in_code = true;
                code_lang = rest.trim();
                code_lines.clear();
            } else {
                blocks.push(MdBlock::CodeBlock {
                    lang: code_lang,
                    code: code_lines.join("\n"),
                });
                in_code = false;
                code_lang = "";
                code_lines.clear();
            }
            continue;
        }

        if in_code {
            code_lines.push(line);
            continue;
        }

        if trimmed.is_empty() {
            flush_para(&mut para_lines, &mut blocks);
            continue;
        }

        if trimmed == "---" || trimmed == "***" || trimmed == "___" {
            flush_para(&mut para_lines, &mut blocks);
            blocks.push(MdBlock::Rule);
            continue;
        }

        if let Some(h) = trimmed.strip_prefix("### ") {
            flush_para(&mut para_lines, &mut blocks);
            blocks.push(MdBlock::Heading { level: 3, text: h });
            continue;
        }
        if let Some(h) = trimmed.strip_prefix("## ") {
            flush_para(&mut para_lines, &mut blocks);
            blocks.push(MdBlock::Heading { level: 2, text: h });
            continue;
        }
        if let Some(h) = trimmed.strip_prefix("# ") {
            flush_para(&mut para_lines, &mut blocks);
            blocks.push(MdBlock::Heading { level: 1, text: h });
            continue;
        }

        if let Some(q) = trimmed.strip_prefix("> ") {
            flush_para(&mut para_lines, &mut blocks);
            blocks.push(MdBlock::Quote(q.to_string()));
            continue;
        }

        let leading_spaces = line.len() - trimmed.len();
        if let Some(item) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("• "))
        {
            flush_para(&mut para_lines, &mut blocks);
            blocks.push(MdBlock::BulletItem {
                indent: leading_spaces / 2,
                text: item,
            });
            continue;
        }

        para_lines.push(line);
    }

    if in_code {
        blocks.push(MdBlock::CodeBlock {
            lang: code_lang,
            code: code_lines.join("\n"),
        });
    } else {
        flush_para(&mut para_lines, &mut blocks);
    }

    blocks
}

fn build_inline_job(text: &str, base_size: f32, base_color: Color32) -> LayoutJob {
    let mut job = LayoutJob::default();
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();
    let mut i = 0;
    let mut buf = String::new();

    let normal_fmt = TextFormat {
        font_id: FontId::new(base_size, FontFamily::Proportional),
        color: base_color,
        ..Default::default()
    };

    let flush = |job: &mut LayoutJob, buf: &mut String, fmt: &TextFormat| {
        if !buf.is_empty() {
            job.append(buf, 0.0, fmt.clone());
            buf.clear();
        }
    };

    while i < len {
        // Inline code `...`
        if chars[i] == '`' {
            if let Some(end) = (i + 1..len).find(|&j| chars[j] == '`') {
                flush(&mut job, &mut buf, &normal_fmt);
                let code: String = chars[i + 1..end].iter().collect();
                job.append(
                    &format!(" {code} "),
                    0.0,
                    TextFormat {
                        font_id: FontId::new(base_size - 1.0, FontFamily::Monospace),
                        color: theme::AMBER_SOFT,
                        background: theme::BG_ELEVATED,
                        ..Default::default()
                    },
                );
                i = end + 1;
                continue;
            }
        }

        // Bold **...**
        if i + 1 < len && chars[i] == '*' && chars[i + 1] == '*' {
            if let Some(end) = (i + 2..len.saturating_sub(1))
                .find(|&j| chars[j] == '*' && chars[j + 1] == '*')
            {
                flush(&mut job, &mut buf, &normal_fmt);
                let bold: String = chars[i + 2..end].iter().collect();
                job.append(
                    &bold,
                    0.0,
                    TextFormat {
                        font_id: FontId::new(base_size, FontFamily::Proportional),
                        color: theme::TEXT_PRIMARY,
                        ..Default::default()
                    },
                );
                i = end + 2;
                continue;
            }
        }

        // Markdown link [label](url) -> show label in accent color
        if chars[i] == '[' {
            if let Some(close_bracket) = (i + 1..len).find(|&j| chars[j] == ']')
                && close_bracket + 1 < len
                && chars[close_bracket + 1] == '('
                && let Some(close_paren) = (close_bracket + 2..len).find(|&j| chars[j] == ')')
            {
                flush(&mut job, &mut buf, &normal_fmt);
                let label: String = chars[i + 1..close_bracket].iter().collect();
                job.append(
                    &label,
                    0.0,
                    TextFormat {
                        font_id: FontId::new(base_size, FontFamily::Proportional),
                        color: theme::ACCENT,
                        underline: Stroke::new(1.0_f32, theme::ACCENT),
                        ..Default::default()
                    },
                );
                i = close_paren + 1;
                continue;
            }
        }

        buf.push(chars[i]);
        i += 1;
    }

    flush(&mut job, &mut buf, &normal_fmt);
    job
}

/// Renders markdown inside an `egui::Ui`. Returns `Some(copied_text)` if the user clicked a Copy button.
pub fn render_markdown(ui: &mut Ui, md: &str) -> Option<String> {
    let mut copied: Option<String> = None;
    let blocks = parse_blocks(md);

    for block in blocks {
        match block {
            MdBlock::Heading { level, text } => {
                ui.add_space(4.0);
                let size = match level {
                    1 => 18.0,
                    2 => 16.0,
                    _ => 14.5,
                };
                let color = if level <= 2 {
                    theme::ACCENT
                } else {
                    theme::TEXT_PRIMARY
                };
                let job = build_inline_job(text, size, color);
                ui.add(egui::Label::new(job).wrap().selectable(true));
            }
            MdBlock::Paragraph(text) => {
                let job = build_inline_job(&text, 14.0, theme::TEXT_BODY);
                ui.add(egui::Label::new(job).wrap().selectable(true));
            }
            MdBlock::BulletItem { indent, text } => {
                ui.horizontal_top(|ui| {
                    ui.add_space((indent as f32) * 14.0 + 4.0);
                    ui.label(RichText::new("•").color(theme::ACCENT).strong());
                    let job = build_inline_job(text, 14.0, theme::TEXT_BODY);
                    ui.add(egui::Label::new(job).wrap().selectable(true));
                });
            }
            MdBlock::Quote(text) => {
                Frame::new()
                    .fill(theme::BG_SURFACE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                    .inner_margin(Margin::symmetric(10, 6))
                    .show(ui, |ui| {
                        ui.set_max_width(ui.available_width());
                        let job = build_inline_job(&text, 13.5, theme::TEXT_MUTED);
                        ui.add(egui::Label::new(job).wrap().selectable(true));
                    });
            }
            MdBlock::Rule => {
                ui.add_space(4.0);
                ui.separator();
                ui.add_space(4.0);
            }
            MdBlock::CodeBlock { lang, code } => {
                ui.add_space(4.0);
                let max_w = ui.available_width();
                Frame::new()
                    .fill(theme::BG_CODE)
                    .stroke(Stroke::new(1.0_f32, theme::BORDER))
                    .corner_radius(CornerRadius::same(theme::RADIUS_CARD))
                    .show(ui, |ui| {
                        ui.set_max_width(max_w);
                        // Header bar (language + Copy button with vector icon)
                        Frame::new()
                            .fill(theme::BG_CODE_HEADER)
                            .corner_radius(CornerRadius {
                                nw: theme::RADIUS_CARD,
                                ne: theme::RADIUS_CARD,
                                sw: 0,
                                se: 0,
                            })
                            .inner_margin(Margin::symmetric(12, 6))
                            .show(ui, |ui| {
                                ui.horizontal(|ui| {
                                    let label = if lang.is_empty() { "code" } else { lang };
                                    ui.label(
                                        RichText::new(label)
                                            .monospace()
                                            .size(11.5)
                                            .color(theme::TEXT_MUTED),
                                    );
                                    ui.with_layout(
                                        egui::Layout::right_to_left(egui::Align::Center),
                                        |ui| {
                                            if icons::icon_button(
                                                ui,
                                                22.0,
                                                theme::BG_ELEVATED,
                                                "Copy code",
                                                icons::paint_copy,
                                                theme::TEXT_MUTED,
                                                theme::TEXT_PRIMARY,
                                            )
                                            .clicked()
                                            {
                                                copied = Some(code.clone());
                                            }
                                        },
                                    );
                                });
                            });

                        Frame::new()
                            .inner_margin(Margin::symmetric(14, 10))
                            .show(ui, |ui| {
                                egui::ScrollArea::horizontal()
                                    .id_salt(ui.next_auto_id())
                                    .show(ui, |ui| {
                                        ui.add(
                                            egui::Label::new(
                                                RichText::new(&code)
                                                    .monospace()
                                                    .size(12.5)
                                                    .color(theme::TEXT_PRIMARY),
                                            )
                                            .selectable(true),
                                        );
                                    });
                            });
                    });
                ui.add_space(4.0);
            }
        }
    }

    copied
}
