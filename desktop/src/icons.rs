use egui::{Color32, CornerRadius, Pos2, Rect, Response, Sense, Stroke, Ui, Vec2, pos2, vec2};

/// Helper that allocates a circular icon button (Tillr APK style) and returns its `Response`.
pub fn icon_button(
    ui: &mut Ui,
    size: f32,
    hover_fill: Color32,
    tooltip: &str,
    paint: impl FnOnce(&egui::Painter, Rect, Color32),
    color: Color32,
    hover_color: Color32,
) -> Response {
    let (rect, resp) = ui.allocate_exact_size(Vec2::splat(size), Sense::click());
    if ui.is_rect_visible(rect) {
        let p = ui.painter();
        if resp.hovered() {
            p.circle_filled(rect.center(), size * 0.5, hover_fill);
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        let fg = if resp.hovered() { hover_color } else { color };
        paint(p, rect.shrink(size * 0.24), fg);
    }
    if !tooltip.is_empty() {
        resp.on_hover_text(tooltip)
    } else {
        resp
    }
}

/// Allocates a non-interactive icon slot of `size x size` and paints into it.
pub fn draw_icon(
    ui: &mut Ui,
    size: f32,
    color: Color32,
    paint: impl FnOnce(&egui::Painter, Rect, Color32),
) {
    let (rect, _) = ui.allocate_exact_size(Vec2::splat(size), Sense::hover());
    if ui.is_rect_visible(rect) {
        paint(ui.painter(), rect.shrink(1.0), color);
    }
}

/// Microphone icon
pub fn paint_mic(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let s = r.width().min(r.height());
    let stroke = Stroke::new(1.5_f32, color);
    let body = Rect::from_center_size(pos2(c.x, c.y - s * 0.14), vec2(s * 0.3, s * 0.54));
    p.rect_stroke(
        body,
        CornerRadius::same((s * 0.15) as u8),
        stroke,
        egui::StrokeKind::Middle,
    );
    let rad = s * 0.3;
    let arc: Vec<Pos2> = (0..=10)
        .map(|i| {
            let a = std::f32::consts::PI * i as f32 / 10.0;
            pos2(c.x + rad * a.cos(), c.y - s * 0.02 + rad * a.sin())
        })
        .collect();
    p.add(egui::Shape::line(arc, stroke));
    p.line_segment(
        [pos2(c.x, c.y + s * 0.28), pos2(c.x, c.y + s * 0.44)],
        stroke,
    );
}

/// Plus (`+`) icon
pub fn paint_plus(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let half = r.width().min(r.height()) * 0.42;
    let stroke = Stroke::new(1.8_f32, color);
    p.line_segment([pos2(c.x - half, c.y), pos2(c.x + half, c.y)], stroke);
    p.line_segment([pos2(c.x, c.y - half), pos2(c.x, c.y + half)], stroke);
}

/// Close (`×`) icon
pub fn paint_close(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let d = r.width().min(r.height()) * 0.34;
    let stroke = Stroke::new(1.6_f32, color);
    p.line_segment([pos2(c.x - d, c.y - d), pos2(c.x + d, c.y + d)], stroke);
    p.line_segment([pos2(c.x + d, c.y - d), pos2(c.x - d, c.y + d)], stroke);
}

/// Vertical three dots (`⋮`) icon
pub fn paint_more_vertical(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let step = r.width().min(r.height()) * 0.34;
    for dy in [-step, 0.0, step] {
        p.circle_filled(pos2(c.x, c.y + dy), 1.6, color);
    }
}

/// Refresh circular arrow icon
pub fn paint_refresh(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let rad = r.width().min(r.height()) * 0.38;
    let stroke = Stroke::new(1.5_f32, color);
    let steps = 14;
    let start_angle = -std::f32::consts::FRAC_PI_4;
    let sweep = std::f32::consts::TAU * 0.76;
    let mut pts = Vec::with_capacity(steps + 1);
    for i in 0..=steps {
        let a = start_angle + sweep * (i as f32 / steps as f32);
        pts.push(pos2(c.x + rad * a.cos(), c.y + rad * a.sin()));
    }
    p.add(egui::Shape::line(pts, stroke));

    // Arrowhead at start_angle
    let tip = pos2(c.x + rad * start_angle.cos(), c.y + rad * start_angle.sin());
    let head = rad * 0.52;
    p.line_segment([tip, pos2(tip.x - head, tip.y - head * 0.15)], stroke);
    p.line_segment([tip, pos2(tip.x + head * 0.15, tip.y - head)], stroke);
}

/// Magnifying glass search icon
pub fn paint_search(p: &egui::Painter, r: Rect, color: Color32) {
    let rad = r.width().min(r.height()) * 0.30;
    let c = pos2(r.center().x - rad * 0.25, r.center().y - rad * 0.25);
    let stroke = Stroke::new(1.5_f32, color);
    p.circle_stroke(c, rad, stroke);
    let diag = rad * 0.72;
    let handle_start = pos2(c.x + diag, c.y + diag);
    let handle_end = pos2(c.x + diag + rad * 0.75, c.y + diag + rad * 0.75);
    p.line_segment([handle_start, handle_end], stroke);
}

/// Download into a tray, for install actions
pub fn paint_download(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let s = r.width().min(r.height());
    let stroke = Stroke::new(1.6_f32, color);
    let tip = pos2(c.x, c.y + s * 0.14);
    p.line_segment([pos2(c.x, c.y - s * 0.40), tip], stroke);
    for dx in [-s * 0.22, s * 0.22] {
        p.line_segment([pos2(c.x + dx, tip.y - s * 0.22), tip], stroke);
    }
    let (left, right) = (c.x - s * 0.38, c.x + s * 0.38);
    let (top, bottom) = (c.y + s * 0.18, c.y + s * 0.38);
    p.add(egui::Shape::line(
        vec![
            pos2(left, top),
            pos2(left, bottom),
            pos2(right, bottom),
            pos2(right, top),
        ],
        stroke,
    ));
}

/// Chevron right (`>`)
pub fn paint_chevron_right(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let w = r.width().min(r.height()) * 0.22;
    let h = r.width().min(r.height()) * 0.34;
    let stroke = Stroke::new(1.6_f32, color);
    p.line_segment([pos2(c.x - w, c.y - h), pos2(c.x + w, c.y)], stroke);
    p.line_segment([pos2(c.x + w, c.y), pos2(c.x - w, c.y + h)], stroke);
}

/// Chevron down (`v`)
pub fn paint_chevron_down(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let w = r.width().min(r.height()) * 0.34;
    let h = r.width().min(r.height()) * 0.22;
    let stroke = Stroke::new(1.6_f32, color);
    p.line_segment([pos2(c.x - w, c.y - h), pos2(c.x, c.y + h)], stroke);
    p.line_segment([pos2(c.x, c.y + h), pos2(c.x + w, c.y - h)], stroke);
}

/// Chevron up (`^`)
pub fn paint_chevron_up(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let w = r.width().min(r.height()) * 0.34;
    let h = r.width().min(r.height()) * 0.22;
    let stroke = Stroke::new(1.6_f32, color);
    p.line_segment([pos2(c.x - w, c.y + h), pos2(c.x, c.y - h)], stroke);
    p.line_segment([pos2(c.x, c.y - h), pos2(c.x + w, c.y + h)], stroke);
}

/// Checkmark icon (tool done)
pub fn paint_check(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let s = r.width().min(r.height()) * 0.38;
    let stroke = Stroke::new(1.8_f32, color);
    let p1 = pos2(c.x - s * 0.9, c.y + s * 0.05);
    let p2 = pos2(c.x - s * 0.2, c.y + s * 0.75);
    let p3 = pos2(c.x + s * 0.95, c.y - s * 0.65);
    p.line_segment([p1, p2], stroke);
    p.line_segment([p2, p3], stroke);
}

/// Push-pin icon; `filled` paints the head solid (pinned state).
pub fn paint_pin(p: &egui::Painter, r: Rect, color: Color32, filled: bool) {
    let c = r.center();
    let w = r.width().min(r.height());
    let stroke = Stroke::new(1.4_f32, color);
    let at = |x: f32, y: f32| pos2(c.x + w * x, c.y + w * y);
    // Upright thumbtack: cap, tapered body, flange, needle.
    let body = vec![
        at(-0.18, -0.42),
        at(0.18, -0.42),
        at(0.2, 0.1),
        at(-0.2, 0.1),
    ];
    p.add(if filled {
        egui::Shape::convex_polygon(body, color, stroke)
    } else {
        egui::Shape::closed_line(body, stroke)
    });
    p.line_segment([at(-0.3, -0.42), at(0.3, -0.42)], stroke);
    p.line_segment([at(-0.38, 0.1), at(0.38, 0.1)], stroke);
    p.line_segment([at(0.0, 0.1), at(0.0, 0.5)], stroke);
}

/// Upward send arrow icon
pub fn paint_send_arrow(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let h = r.height() * 0.36;
    let w = r.width() * 0.30;
    let stroke = Stroke::new(2.0_f32, color);
    let top = pos2(c.x, c.y - h);
    let bot = pos2(c.x, c.y + h);
    p.line_segment([bot, top], stroke);
    p.line_segment([top, pos2(c.x - w, c.y - h + w)], stroke);
    p.line_segment([top, pos2(c.x + w, c.y - h + w)], stroke);
}

/// Two opposite horizontal arrows icon (handoff / switch)
pub fn paint_swap(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let s = r.width().min(r.height()) * 0.36;
    let stroke = Stroke::new(1.8_f32, color);
    let head = s * 0.55;
    // top arrow pointing right
    let y1 = c.y - s * 0.42;
    p.line_segment([pos2(c.x - s, y1), pos2(c.x + s, y1)], stroke);
    p.line_segment([pos2(c.x + s, y1), pos2(c.x + s - head, y1 - head)], stroke);
    p.line_segment([pos2(c.x + s, y1), pos2(c.x + s - head, y1 + head)], stroke);
    // bottom arrow pointing left
    let y2 = c.y + s * 0.42;
    p.line_segment([pos2(c.x + s, y2), pos2(c.x - s, y2)], stroke);
    p.line_segment([pos2(c.x - s, y2), pos2(c.x - s + head, y2 - head)], stroke);
    p.line_segment([pos2(c.x - s, y2), pos2(c.x - s + head, y2 + head)], stroke);
}

/// Stop rounded square icon
pub fn paint_stop_square(p: &egui::Painter, r: Rect, color: Color32) {
    let side = r.width().min(r.height()) * 0.56;
    let sq = Rect::from_center_size(r.center(), Vec2::splat(side));
    p.rect_filled(sq, CornerRadius::same(2), color);
}

/// Paperclip / attach image icon
pub fn paint_paperclip(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let s = r.width().min(r.height()) * 0.36;
    let stroke = Stroke::new(1.5_f32, color);
    // Clean stylized image-frame icon (clearer than complex rotated paperclip)
    let frame = Rect::from_center_size(c, vec2(s * 2.1, s * 1.7));
    p.rect_stroke(
        frame,
        CornerRadius::same(2),
        stroke,
        egui::StrokeKind::Inside,
    );
    // Mountain peaks inside frame
    let b = frame.bottom() - 2.0;
    p.line_segment(
        [
            pos2(frame.left() + 2.0, b),
            pos2(frame.left() + frame.width() * 0.38, frame.center().y),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(frame.left() + frame.width() * 0.38, frame.center().y),
            pos2(frame.left() + frame.width() * 0.62, b - 1.5),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(frame.left() + frame.width() * 0.56, b - 2.5),
            pos2(frame.left() + frame.width() * 0.76, frame.center().y - 1.0),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(frame.left() + frame.width() * 0.76, frame.center().y - 1.0),
            pos2(frame.right() - 2.0, b),
        ],
        stroke,
    );
    // Sun dot
    p.circle_filled(
        pos2(
            frame.left() + frame.width() * 0.28,
            frame.top() + frame.height() * 0.30,
        ),
        1.2,
        color,
    );
}

/// Phone outline with a speaker slot, used for remote access
pub fn paint_phone(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let h = r.height() * 0.88;
    let body = Rect::from_center_size(c, vec2(h * 0.6, h));
    let stroke = Stroke::new(1.4_f32, color);
    p.rect_stroke(
        body,
        CornerRadius::same(3),
        stroke,
        egui::StrokeKind::Inside,
    );
    for y in [body.top() + h * 0.17, body.bottom() - h * 0.17] {
        p.line_segment([pos2(c.x - h * 0.09, y), pos2(c.x + h * 0.09, y)], stroke);
    }
}

/// Folder icon (projects in New Chat modal)
pub fn paint_folder(p: &egui::Painter, r: Rect, color: Color32) {
    let w = r.width() * 0.84;
    let h = r.height() * 0.68;
    let c = r.center();
    let left = c.x - w * 0.5;
    let top = c.y - h * 0.5;
    let right = c.x + w * 0.5;
    let bot = c.y + h * 0.5;
    let tab_h = h * 0.24;
    let tab_w = w * 0.42;
    let pts = vec![
        pos2(left, top + tab_h),
        pos2(left, top),
        pos2(left + tab_w, top),
        pos2(left + tab_w + tab_h, top + tab_h),
        pos2(right, top + tab_h),
        pos2(right, bot),
        pos2(left, bot),
        pos2(left, top + tab_h),
    ];
    p.add(egui::Shape::line(pts, Stroke::new(1.4_f32, color)));
}

/// Gauge (half dial with a needle), used for the reasoning effort
pub fn paint_gauge(p: &egui::Painter, r: Rect, color: Color32) {
    let radius = r.width().min(r.height()) * 0.44;
    let c = pos2(r.center().x, r.center().y + radius * 0.4);
    let at = |angle: f32, len: f32| pos2(c.x + angle.cos() * len, c.y - angle.sin() * len);
    let arc = (0..=12)
        .map(|i| at(std::f32::consts::PI * i as f32 / 12.0, radius))
        .collect();
    let stroke = Stroke::new(1.4_f32, color);
    p.add(egui::Shape::line(arc, stroke));
    p.line_segment([c, at(std::f32::consts::FRAC_PI_3, radius * 0.75)], stroke);
}

/// Sliders (three horizontal lines with knobs), used for the chat options
pub fn paint_sliders(p: &egui::Painter, r: Rect, color: Color32) {
    let s = r.width().min(r.height());
    let c = r.center();
    let stroke = Stroke::new(1.4_f32, color);
    for (dy, knob) in [(-0.28, 0.14), (0.0, -0.16), (0.28, 0.04)] {
        let y = c.y + s * dy;
        p.line_segment([pos2(c.x - s * 0.4, y), pos2(c.x + s * 0.4, y)], stroke);
        p.circle_filled(pos2(c.x + s * knob, y), s * 0.11, color);
    }
}

/// Copy (two overlapping rectangles) icon
pub fn paint_copy(p: &egui::Painter, r: Rect, color: Color32) {
    let s = r.width().min(r.height()) * 0.58;
    let stroke = Stroke::new(1.3_f32, color);
    let front = Rect::from_min_size(
        pos2(r.center().x - s * 0.28, r.center().y - s * 0.28),
        Vec2::splat(s),
    );
    let back = Rect::from_min_size(
        pos2(r.center().x - s * 0.62, r.center().y - s * 0.62),
        Vec2::splat(s),
    );
    p.rect_stroke(
        back,
        CornerRadius::same(1),
        stroke,
        egui::StrokeKind::Inside,
    );
    p.rect_stroke(
        front,
        CornerRadius::same(1),
        stroke,
        egui::StrokeKind::Inside,
    );
}

/// Pencil (edit) icon
pub fn paint_pencil(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let s = r.width().min(r.height());
    let stroke = Stroke::new(1.3_f32, color);
    let at = |x: f32, y: f32| pos2(c.x + x * s, c.y + y * s);
    p.add(egui::Shape::closed_line(
        vec![
            at(-0.46, 0.46),
            at(-0.38, 0.18),
            at(0.22, -0.42),
            at(0.42, -0.22),
            at(-0.18, 0.38),
        ],
        stroke,
    ));
    p.line_segment([at(0.08, -0.28), at(0.28, -0.08)], stroke);
}

/// Trash can (remove) icon
pub fn paint_trash(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let s = r.width().min(r.height());
    let stroke = Stroke::new(1.3_f32, color);
    let at = |x: f32, y: f32| pos2(c.x + x * s, c.y + y * s);
    p.line_segment([at(-0.46, -0.28), at(0.46, -0.28)], stroke);
    p.add(egui::Shape::line(
        vec![
            at(-0.16, -0.28),
            at(-0.16, -0.46),
            at(0.16, -0.46),
            at(0.16, -0.28),
        ],
        stroke,
    ));
    p.add(egui::Shape::line(
        vec![
            at(-0.34, -0.28),
            at(-0.28, 0.46),
            at(0.28, 0.46),
            at(0.34, -0.28),
        ],
        stroke,
    ));
    p.line_segment([at(-0.1, -0.08), at(-0.1, 0.26)], stroke);
    p.line_segment([at(0.1, -0.08), at(0.1, 0.26)], stroke);
}

/// Settings gear icon
pub fn paint_settings(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let rad = r.width().min(r.height()) * 0.30;
    let stroke = Stroke::new(1.5_f32, color);
    p.circle_stroke(c, rad * 0.62, stroke);
    let teeth = 8usize;
    let inner = rad * 0.92;
    let outer = rad * 1.42;
    for i in 0..teeth {
        let a = (i as f32) * (std::f32::consts::TAU / teeth as f32);
        let p0 = pos2(c.x + inner * a.cos(), c.y + inner * a.sin());
        let p1 = pos2(c.x + outer * a.cos(), c.y + outer * a.sin());
        p.line_segment([p0, p1], Stroke::new(1.7_f32, color));
    }
}

/// Stacked layers icon (for Models & Subscriptions)
pub fn paint_layers(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let w = r.width() * 0.36;
    let h = r.height() * 0.14;
    let dy = r.height() * 0.13;
    let stroke = Stroke::new(1.4_f32, color);
    let top = vec![
        pos2(c.x, c.y - dy - h),
        pos2(c.x + w, c.y - dy),
        pos2(c.x, c.y - dy + h),
        pos2(c.x - w, c.y - dy),
    ];
    p.add(egui::Shape::closed_line(top, stroke));
    p.line_segment(
        [
            pos2(c.x - w, c.y + dy * 0.15),
            pos2(c.x, c.y + dy * 0.15 + h),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(c.x + w, c.y + dy * 0.15),
            pos2(c.x, c.y + dy * 0.15 + h),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(c.x - w, c.y + dy * 1.25),
            pos2(c.x, c.y + dy * 1.25 + h),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(c.x + w, c.y + dy * 1.25),
            pos2(c.x, c.y + dy * 1.25 + h),
        ],
        stroke,
    );
}

/// Bell icon (for Notifications)
pub fn paint_bell(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let s = r.width().min(r.height());
    let stroke = Stroke::new(1.4_f32, color);
    let top_y = c.y - s * 0.28;
    let bot_y = c.y + s * 0.15;
    let hw = s * 0.28;
    p.line_segment(
        [
            pos2(c.x - hw * 0.72, top_y + s * 0.12),
            pos2(c.x - hw * 0.72, bot_y - s * 0.04),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(c.x + hw * 0.72, top_y + s * 0.12),
            pos2(c.x + hw * 0.72, bot_y - s * 0.04),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(c.x - hw * 0.72, top_y + s * 0.12),
            pos2(c.x - hw * 0.35, top_y),
        ],
        stroke,
    );
    p.line_segment(
        [pos2(c.x - hw * 0.35, top_y), pos2(c.x + hw * 0.35, top_y)],
        stroke,
    );
    p.line_segment(
        [
            pos2(c.x + hw * 0.35, top_y),
            pos2(c.x + hw * 0.72, top_y + s * 0.12),
        ],
        stroke,
    );
    p.line_segment([pos2(c.x - hw, bot_y), pos2(c.x + hw, bot_y)], stroke);
    p.line_segment(
        [
            pos2(c.x - hw * 0.72, bot_y - s * 0.04),
            pos2(c.x - hw, bot_y),
        ],
        stroke,
    );
    p.line_segment(
        [
            pos2(c.x + hw * 0.72, bot_y - s * 0.04),
            pos2(c.x + hw, bot_y),
        ],
        stroke,
    );
    p.circle_filled(
        pos2(c.x, bot_y + s * 0.12),
        (s * 0.075).clamp(1.0, 1.8),
        color,
    );
}

/// Solid status dot
/// Terminal (`>_`) icon
pub fn paint_terminal(p: &egui::Painter, r: Rect, color: Color32) {
    let s = Stroke::new(1.6_f32, color);
    let w = r.width();
    let h = r.height();
    let x = r.min.x;
    let y = r.min.y;
    // Chevron '>'
    let top = pos2(x + w * 0.14, y + h * 0.24);
    let mid = pos2(x + w * 0.46, y + h * 0.50);
    let bot = pos2(x + w * 0.14, y + h * 0.76);
    p.line_segment([top, mid], s);
    p.line_segment([mid, bot], s);
    // Underscore '_'
    p.line_segment(
        [
            pos2(x + w * 0.54, y + h * 0.76),
            pos2(x + w * 0.88, y + h * 0.76),
        ],
        s,
    );
}

/// Wordmark height relative to the font size.
const WORDMARK_HEIGHT_RATIO: f32 = 0.8;
/// Source artwork size (see `TillrWordmark` in the mobile app): 260x160 units.
const WORDMARK_SRC_W: f32 = 260.0;
const WORDMARK_SRC_H: f32 = 160.0;
/// Bars of the geometric wordmark as (x, y, w, h) in source units; the first is
/// the gold crossbar, the rest are grey.
const WORDMARK_BARS: [(f32, f32, f32, f32); 7] = [
    (0.0, 0.0, 100.0, 22.0),
    (40.0, 46.0, 20.0, 114.0),
    (80.0, 46.0, 20.0, 114.0),
    (120.0, 0.0, 20.0, 160.0),
    (160.0, 0.0, 20.0, 160.0),
    (200.0, 46.0, 20.0, 114.0),
    (200.0, 46.0, 60.0, 22.0),
];

/// Size of the geometric "tillr" wordmark for `font_size`.
pub fn wordmark_layout(font_size: f32) -> Vec2 {
    let h = font_size * WORDMARK_HEIGHT_RATIO;
    vec2(h * WORDMARK_SRC_W / WORDMARK_SRC_H, h)
}

/// Paints the geometric wordmark filling `r` (square-cornered filled rects).
pub fn paint_wordmark(p: &egui::Painter, r: Rect) {
    let s = r.height() / WORDMARK_SRC_H;
    for (i, &(x, y, w, h)) in WORDMARK_BARS.iter().enumerate() {
        let rect = Rect::from_min_size(pos2(r.left() + x * s, r.top() + y * s), vec2(w * s, h * s));
        let color = if i == 0 {
            crate::theme::BRAND_GOLD
        } else {
            crate::theme::TEXT_DIM
        };
        p.rect_filled(rect, CornerRadius::ZERO, color);
    }
}

/// Draws the "tillr" wordmark at the cursor, vertically centred in a text row of
/// `font_size`. Returns the click-sensing response.
pub fn draw_wordmark(ui: &mut Ui, font_size: f32) -> egui::Response {
    let size = wordmark_layout(font_size);
    let row_h = ui.fonts(|f| f.row_height(&egui::FontId::proportional(font_size)));
    let (rect, resp) = ui.allocate_exact_size(vec2(size.x, row_h.max(size.y)), Sense::click());
    if ui.is_rect_visible(rect) {
        let mark = Rect::from_center_size(rect.center(), size);
        paint_wordmark(ui.painter(), mark);
    }
    resp
}

/// Window / taskbar icon decoded from the bundled PNG.
pub fn app_icon_data() -> Option<egui::IconData> {
    let img = image::load_from_memory(include_bytes!("../assets/tillr-icon-256.png")).ok()?;
    let rgba = img.to_rgba8();
    let (width, height) = rgba.dimensions();
    Some(egui::IconData {
        rgba: rgba.into_raw(),
        width,
        height,
    })
}

pub fn paint_dot(p: &egui::Painter, r: Rect, color: Color32) {
    let rad = (r.width().min(r.height()) * 0.36).clamp(2.5, 5.0);
    p.circle_filled(r.center(), rad, color);
}

/// Animated tiny spinner arc for running tools
pub fn paint_spinner_arc(p: &egui::Painter, r: Rect, color: Color32, time_secs: f64) {
    let c: Pos2 = r.center();
    let rad = r.width().min(r.height()) * 0.38;
    let start = (time_secs * 5.0) as f32;
    let sweep = std::f32::consts::PI * 1.35;
    let steps = 12;
    let mut pts = Vec::with_capacity(steps + 1);
    for i in 0..=steps {
        let a = start + sweep * (i as f32 / steps as f32);
        pts.push(pos2(c.x + rad * a.cos(), c.y + rad * a.sin()));
    }
    p.add(egui::Shape::line(pts, Stroke::new(1.7_f32, color)));
}

/// Antigravity / Gemini 4-point curved sparkle brand mark
pub fn paint_agy_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let rad = r.width().min(r.height()) * 0.48;
    let cubic = |t: f32, p0: (f32, f32), p1: (f32, f32), p2: (f32, f32), p3: (f32, f32)| -> Pos2 {
        let u = 1.0 - t;
        let x =
            u * u * u * p0.0 + 3.0 * u * u * t * p1.0 + 3.0 * u * t * t * p2.0 + t * t * t * p3.0;
        let y =
            u * u * u * p0.1 + 3.0 * u * u * t * p1.1 + 3.0 * u * t * t * p2.1 + t * t * t * p3.1;
        pos2(c.x + x * rad, c.y + y * rad)
    };
    let quads = [
        ((0.0, -1.0), (0.11, -0.36), (0.36, -0.11), (1.0, 0.0)),
        ((1.0, 0.0), (0.36, 0.11), (0.11, 0.36), (0.0, 1.0)),
        ((0.0, 1.0), (-0.11, 0.36), (-0.36, 0.11), (-1.0, 0.0)),
        ((-1.0, 0.0), (-0.36, -0.11), (-0.11, -0.36), (0.0, -1.0)),
    ];
    let steps = 8usize;
    let mut mesh = egui::epaint::Mesh::default();
    let uv = egui::epaint::WHITE_UV;
    mesh.vertices
        .push(egui::epaint::Vertex { pos: c, uv, color });
    for &(p0, p1, p2, p3) in &quads {
        for s in 0..steps {
            let t = s as f32 / steps as f32;
            let pos = cubic(t, p0, p1, p2, p3);
            mesh.vertices.push(egui::epaint::Vertex { pos, uv, color });
        }
    }
    let n = (quads.len() * steps) as u32;
    for i in 0..n {
        let a = 1 + i;
        let b = 1 + ((i + 1) % n);
        mesh.indices.extend_from_slice(&[0, a, b]);
    }
    p.add(egui::Shape::mesh(mesh));
}

/// Anthropic Claude starburst brand mark
pub fn paint_claude_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let size = r.width().min(r.height());
    let rad = size * 0.45;
    let sw = (size * 0.14).clamp(1.25, 2.2);
    let stroke = Stroke::new(sw, color);
    let rays = 8usize;
    let tilt = 0.18_f32;
    for i in 0..rays {
        let angle = tilt + (i as f32) * (std::f32::consts::TAU / rays as f32);
        let len = if i % 2 == 0 { rad } else { rad * 0.86 };
        let tip = pos2(c.x + len * angle.cos(), c.y + len * angle.sin());
        p.line_segment([c, tip], stroke);
    }
    p.circle_filled(c, (size * 0.15).clamp(1.5, 2.8), color);
}

/// Simple `</>` glyph for OpenCode.
pub fn paint_opencode_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let size = r.width().min(r.height());
    let h = size * 0.4;
    let w = size * 0.2;
    let stroke = Stroke::new((size * 0.12).clamp(1.25, 2.2), color);
    let dx = size * 0.32;
    // "<"
    p.line_segment(
        [pos2(c.x - dx + w, c.y - h * 0.8), pos2(c.x - dx - w, c.y)],
        stroke,
    );
    p.line_segment(
        [pos2(c.x - dx - w, c.y), pos2(c.x - dx + w, c.y + h * 0.8)],
        stroke,
    );
    // ">"
    p.line_segment(
        [pos2(c.x + dx - w, c.y - h * 0.8), pos2(c.x + dx + w, c.y)],
        stroke,
    );
    p.line_segment(
        [pos2(c.x + dx + w, c.y), pos2(c.x + dx - w, c.y + h * 0.8)],
        stroke,
    );
    // "/"
    p.line_segment(
        [pos2(c.x + w * 0.5, c.y - h), pos2(c.x - w * 0.5, c.y + h)],
        stroke,
    );
}

/// Geometric hexagonal knot emblem for OpenAI Codex.
pub fn paint_codex_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let size = r.width().min(r.height());
    let outer_r = size * 0.44;
    let inner_r = size * 0.21;
    let stroke = Stroke::new((size * 0.11).clamp(1.15, 2.0), color);
    let sides = 6usize;
    let mut outer = [pos2(0.0, 0.0); 6];
    let mut inner = [pos2(0.0, 0.0); 6];
    for i in 0..sides {
        let angle = -std::f32::consts::FRAC_PI_2 + (i as f32) * (std::f32::consts::TAU / 6.0);
        outer[i] = pos2(c.x + outer_r * angle.cos(), c.y + outer_r * angle.sin());
        let inner_angle = angle + std::f32::consts::FRAC_PI_6;
        inner[i] = pos2(
            c.x + inner_r * inner_angle.cos(),
            c.y + inner_r * inner_angle.sin(),
        );
    }
    for i in 0..sides {
        let next = (i + 1) % sides;
        // Outer hexagonal frame
        p.line_segment([outer[i], outer[next]], stroke);
        // Inner knot chord linking each outer corner to an inner vertex
        p.line_segment([outer[i], inner[i]], stroke);
        p.line_segment([inner[i], inner[next]], stroke);
    }
}

/// Simple pilot-visor glyph for GitHub Copilot: a rounded head outline with two eyes.
pub fn paint_copilot_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let size = r.width().min(r.height());
    let stroke = Stroke::new((size * 0.11).clamp(1.15, 2.0), color);
    let head = Rect::from_center_size(c, egui::vec2(size * 0.88, size * 0.64));
    p.rect_stroke(head, size * 0.26, stroke, egui::StrokeKind::Inside);
    let eye_dx = size * 0.17;
    let eye_half = size * 0.09;
    for sx in [-1.0, 1.0] {
        let x = c.x + sx * eye_dx;
        p.line_segment([pos2(x, c.y - eye_half), pos2(x, c.y + eye_half)], stroke);
    }
}

/// Simple "K" glyph for Kimi: a vertical stem and two diagonal strokes.
pub fn paint_kimi_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let size = r.width().min(r.height());
    let stroke = Stroke::new((size * 0.11).clamp(1.15, 2.0), color);
    let h = size * 0.38;
    let x = c.x - size * 0.2;
    p.line_segment([pos2(x, c.y - h), pos2(x, c.y + h)], stroke);
    p.line_segment([pos2(c.x + size * 0.24, c.y - h), pos2(x, c.y)], stroke);
    p.line_segment([pos2(x, c.y), pos2(c.x + size * 0.24, c.y + h)], stroke);
}

/// Stylized geometric slash-circle glyph for Grok.
pub fn paint_grok_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let size = r.width().min(r.height());
    let stroke = Stroke::new((size * 0.11).clamp(1.15, 2.0), color);
    let radius = size * 0.34;
    p.circle_stroke(c, radius, stroke);
    let d = size * 0.44;
    p.line_segment([pos2(c.x - d, c.y + d), pos2(c.x + d, c.y - d)], stroke);
}

/// Crisp geometric pixel-"M" mark inspired by Mistral.
pub fn paint_mistral_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let size = r.width().min(r.height());
    let cell = size * 0.16;
    let x0 = c.x - cell * 2.5;
    let y0 = c.y - cell * 2.5;
    let block = |col: f32, row: f32, w: f32, h: f32| {
        p.rect_filled(
            Rect::from_min_size(
                pos2(x0 + col * cell, y0 + row * cell),
                egui::vec2(w * cell, h * cell),
            ),
            0.0,
            color,
        );
    };
    block(0.0, 0.0, 1.0, 5.0);
    block(4.0, 0.0, 1.0, 5.0);
    block(1.0, 1.0, 1.0, 1.0);
    block(3.0, 1.0, 1.0, 1.0);
    block(2.0, 2.0, 1.0, 1.0);
}

/// Simple diamond with a center dot for the native (API key / local model) agent.
pub fn paint_native_logo(p: &egui::Painter, r: Rect, color: Color32) {
    let c = r.center();
    let size = r.width().min(r.height());
    let d = size * 0.44;
    let stroke = Stroke::new((size * 0.11).clamp(1.15, 2.0), color);
    let pts = [
        pos2(c.x, c.y - d),
        pos2(c.x + d, c.y),
        pos2(c.x, c.y + d),
        pos2(c.x - d, c.y),
    ];
    for i in 0..4 {
        p.line_segment([pts[i], pts[(i + 1) % 4]], stroke);
    }
    p.circle_filled(c, size * 0.09, color);
}

/// Dispatches the brand icon for an agent
pub fn paint_agent_logo(
    agent: crate::protocol::AgentType,
    p: &egui::Painter,
    r: Rect,
    color: Color32,
) {
    match agent {
        crate::protocol::AgentType::Agy => paint_agy_logo(p, r, color),
        crate::protocol::AgentType::Claude => paint_claude_logo(p, r, color),
        crate::protocol::AgentType::Opencode => paint_opencode_logo(p, r, color),
        crate::protocol::AgentType::Codex => paint_codex_logo(p, r, color),
        crate::protocol::AgentType::Copilot => paint_copilot_logo(p, r, color),
        crate::protocol::AgentType::Kimi => paint_kimi_logo(p, r, color),
        crate::protocol::AgentType::Grok => paint_grok_logo(p, r, color),
        crate::protocol::AgentType::Mistral => paint_mistral_logo(p, r, color),
        crate::protocol::AgentType::Native => paint_native_logo(p, r, color),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wordmark_layout_scales_with_font_size() {
        let a = wordmark_layout(20.0);
        let b = wordmark_layout(40.0);
        assert!((b.y - a.y * 2.0).abs() < 1e-4);
        assert!((b.x - a.x * 2.0).abs() < 1e-3);
    }

    #[test]
    fn wordmark_keeps_aspect_and_height_ratio() {
        let l = wordmark_layout(44.0);
        assert!((l.y - 44.0 * WORDMARK_HEIGHT_RATIO).abs() < 1e-4);
        assert!((l.x / l.y - 260.0 / 160.0).abs() < 1e-4);
    }

    #[test]
    fn wordmark_bars_stay_inside_artwork() {
        for (x, y, w, h) in WORDMARK_BARS {
            assert!(x + w <= WORDMARK_SRC_W && y + h <= WORDMARK_SRC_H);
        }
    }
}
