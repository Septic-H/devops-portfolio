(() => {
    const host = document.querySelector('[data-ascii-glow]');
    if (!host) return;

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    host.appendChild(canvas);

    const OPTIONS = {
        // Dimmest to brightest, sampled along the light.
        // Kept dark so muted text stays above 4.5:1 over the brightest gradient.
        colors: ['#1c1307', '#3a270d', '#5f4219', '#8a6331'],
        // Dimmest to brightest glyphs.
        chars: ' .:-=+*x#%@',
        cell: 15, // cell height in px; width follows a monospace ratio
        density: 0.85, // share of cells that carry a glyph
        flicker: 0.25, // how often glyphs swap brightness
        flow: 0.6, // how much the light wavers
        speed: 1,
        gradientOpacity: 0.8,
        glyphOpacity: 0.8,
        trailRadius: 70, // px around the pointer that scrambles
        trailLife: 0.7, // s
        clickLife: 1.2, // s
        introSeconds: 2.2,
        fps: 30,
    };
    const FONT_STACK = "ui-monospace, 'SF Mono', 'Cascadia Mono', 'JetBrains Mono', Menlo, Consolas, monospace";
    const LEVELS = 24; // colour buckets for batching draw calls

    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const chars = [...OPTIONS.chars];
    const glyphs = chars.filter((c) => c !== ' ');

    // ---------- small maths helpers ----------
    const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
    const smooth = (a, b, x) => {
        const t = clamp01((x - a) / (b - a));
        return t * t * (3 - 2 * t);
    };
    const hash = (x, y, s = 0) => {
        const h = Math.sin(x * 127.1 + y * 311.7 + s * 74.7) * 43758.5453;
        return h - Math.floor(h);
    };
    const noise = (x, y) => {
        const ix = Math.floor(x);
        const iy = Math.floor(y);
        const fx = x - ix;
        const fy = y - iy;
        const ux = fx * fx * (3 - 2 * fx);
        const uy = fy * fy * (3 - 2 * fy);
        const a = hash(ix, iy);
        const b = hash(ix + 1, iy);
        const c = hash(ix, iy + 1);
        const d = hash(ix + 1, iy + 1);
        return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
    };

    // ---------- colour ramp ----------
    const hexToRgb = (hex) => {
        const n = parseInt(hex.slice(1), 16);
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    };
    const stops = OPTIONS.colors.map(hexToRgb);
    const rampAt = (t) => {
        const x = clamp01(t) * (stops.length - 1);
        const i = Math.min(Math.floor(x), stops.length - 2);
        const f = x - i;
        const a = stops[i];
        const b = stops[i + 1];
        return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    };
    // Glyph colour per bucket: a touch lighter than the gradient behind it.
    const glyphStyles = Array.from({ length: LEVELS }, (_, i) => {
        const t = (i + 0.5) / LEVELS;
        const [r, g, b] = rampAt(0.25 + t * 0.75);
        const alpha = OPTIONS.glyphOpacity * (0.35 + 0.65 * t);
        return `rgba(${r | 0}, ${g | 0}, ${b | 0}, ${alpha.toFixed(3)})`;
    });

    // ---------- state ----------
    const view = { w: 1, h: 1, dpr: 1, cols: 1, rows: 1, cw: 1, ch: 1 };
    const backdrop = document.createElement('canvas'); // one pixel per cell
    const bctx = backdrop.getContext('2d');
    let image = null;
    let buckets = Array.from({ length: LEVELS }, () => []);
    const trail = [];
    const clicks = [];
    let time = 0;
    let glyphTime = 0;
    let intro = reduceMotion ? 1 : 0;
    let visible = true;
    let raf = 0;
    let last = 0;
    let acc = 0;

    const resize = () => {
        const rect = host.getBoundingClientRect();
        view.w = Math.max(1, rect.width);
        view.h = Math.max(1, rect.height);
        view.dpr = Math.min(devicePixelRatio || 1, 2);
        view.ch = OPTIONS.cell;
        view.cw = OPTIONS.cell * 0.6;
        view.cols = Math.ceil(view.w / view.cw);
        view.rows = Math.ceil(view.h / view.ch);
        canvas.width = Math.round(view.w * view.dpr);
        canvas.height = Math.round(view.h * view.dpr);
        backdrop.width = view.cols;
        backdrop.height = view.rows;
        image = bctx.createImageData(view.cols, view.rows);
        draw();
        wake();
    };

    // Brightness of the light at a point. u runs 0..aspect, v runs 0 (bottom)..1.
    const field = (u, v, aspect) => {
        const wu = u + (noise(u * 1.6, v * 1.6 + time * 0.3) - 0.5) * 0.18 * OPTIONS.flow;
        const wv = v + (noise(u * 1.6 + 4.3, v * 1.6 - time * 0.24) - 0.5) * 0.18 * OPTIONS.flow;
        const cx = aspect * (0.5 + 0.06 * Math.sin(time * 0.45));
        const cy = -0.36;
        const rx = Math.max(aspect, 0.9) * 0.68;
        // Keep the light low on tall, narrow screens.
        const ry = (aspect < 1 ? 0.55 : 0.7) * (1 + 0.04 * Math.sin(time * 0.8));
        const d = Math.hypot((wu - cx) / rx, (wv - cy) / ry);
        return clamp01(Math.pow(clamp01(1 - d), 0.9) * 1.5);
    };

    // How scrambled a cell is from the pointer trail and click waves.
    const scrambleAt = (x, y) => {
        let s = 0;
        const r2 = OPTIONS.trailRadius * OPTIONS.trailRadius;
        for (const p of trail) {
            const k = 1 - p.age / OPTIONS.trailLife;
            const dx = x - p.x;
            const dy = y - p.y;
            s = Math.max(s, k * k * Math.exp(-(dx * dx + dy * dy) / r2));
        }
        for (const c of clicks) {
            const k = 1 - c.age / OPTIONS.clickLife;
            const ring = c.age * Math.max(view.w, view.h) * 0.6;
            const d = Math.hypot(x - c.x, y - c.y);
            s = Math.max(s, Math.exp(-(((d - ring) / 36) ** 2)) * k * k * Math.min(1, c.age / 0.08));
        }
        return s;
    };

    const draw = () => {
        if (!image) return;
        const { cols, rows, cw, ch, dpr } = view;
        const aspect = view.w / view.h;
        const data = image.data;
        buckets.forEach((b) => (b.length = 0));
        const tick = glyphTime * 9;
        const frameSeed = Math.floor(glyphTime * 20);
        const busy = trail.length || clicks.length;

        for (let row = 0; row < rows; row++) {
            // Row 0 is the top of the canvas; v counts up from the bottom.
            const v = 1 - (row + 0.5) / rows;
            const reveal = smooth(0, 1, (intro * 1.5 - v * 1.6) / 0.35);
            for (let col = 0; col < cols; col++) {
                const i = (row * cols + col) * 4;
                const u = ((col + 0.5) / cols) * aspect;
                const value = field(u, v, aspect) * (0.7 + 0.3 * reveal);
                const alpha = smooth(0, 0.45, value) * reveal;

                const [r, g, b] = rampAt(smooth(0.2, 1, value));
                data[i] = r;
                data[i + 1] = g;
                data[i + 2] = b;
                data[i + 3] = alpha * OPTIONS.gradientOpacity * 255;

                if (value < 0.04 || alpha < 0.02) continue;

                const level = hash(col * 1.73, row * 1.73, 4.1);
                const wobble =
                    (hash(col, row, Math.floor(tick + level * 9)) - 0.5) * OPTIONS.flicker * 0.4 + (level - 0.5) * 0.1;
                const tone = clamp01(Math.pow(value, 0.75) + wobble);
                const present = hash(col, row, 9.2) < OPTIONS.density * (0.45 + tone * 0.6);
                if (!present) continue;

                let index = Math.round(tone * (chars.length - 1));
                const x = (col + 0.5) * cw;
                const y = (row + 0.5) * ch;
                const decode = Math.max(busy ? scrambleAt(x, y) : 0, 1 - reveal);
                if (decode > 0.02 && hash(col * 3.7, row * 3.7, frameSeed * 5.3) < decode * 1.25) {
                    index = -1 - Math.floor(hash(col, row, frameSeed * 1.37) * glyphs.length);
                }
                if (index === 0) continue;

                const bucket = Math.min(LEVELS - 1, Math.floor(tone * alpha * LEVELS));
                buckets[bucket].push(x, y, index);
            }
        }

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        // Soft gradient: one pixel per cell, smoothed up to full size.
        bctx.putImageData(image, 0, 0);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(backdrop, 0, 0, cols * cw * dpr, rows * ch * dpr);

        // Glyphs, batched by colour bucket.
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.font = `300 ${Math.round(ch * 0.78)}px ${FONT_STACK}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (let l = 0; l < LEVELS; l++) {
            const list = buckets[l];
            if (!list.length) continue;
            ctx.fillStyle = glyphStyles[l];
            for (let k = 0; k < list.length; k += 3) {
                const idx = list[k + 2];
                const char = idx < 0 ? glyphs[-idx - 1] : chars[idx];
                ctx.fillText(char, list[k], list[k + 1] + 1);
            }
        }
    };

    const step = (dt) => {
        if (!reduceMotion) {
            time += dt * OPTIONS.speed * 0.5;
            glyphTime += dt * Math.max(OPTIONS.speed, 0.15);
        }
        if (intro < 1) intro = Math.min(1, intro + dt / OPTIONS.introSeconds);
        for (const p of trail) p.age += dt;
        while (trail.length && trail[trail.length - 1].age > OPTIONS.trailLife) trail.pop();
        for (const c of clicks) c.age += dt;
        while (clicks.length && clicks[clicks.length - 1].age > OPTIONS.clickLife) clicks.pop();
    };

    const frame = (now) => {
        raf = 0;
        if (!visible || document.hidden) return;
        const dt = last ? Math.min((now - last) / 1000, 0.1) : 0;
        last = now;
        acc += dt;
        if (acc >= 1 / OPTIONS.fps || dt === 0) {
            step(acc || 1 / OPTIONS.fps);
            acc = 0;
            draw();
        }
        const animating = !reduceMotion || intro < 1 || trail.length || clicks.length;
        if (animating) raf = requestAnimationFrame(frame);
        else last = 0;
    };

    function wake() {
        if (!raf && visible && !document.hidden) raf = requestAnimationFrame(frame);
    }

    // ---------- input ----------
    const local = (e) => {
        const rect = host.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        return x >= 0 && y >= 0 && x <= rect.width && y <= rect.height ? { x, y } : null;
    };

    if (!reduceMotion) {
        addEventListener(
            'pointermove',
            (e) => {
                const p = local(e);
                if (!p) return;
                const head = trail[0];
                if (head && Math.hypot(p.x - head.x, p.y - head.y) < 8) return;
                trail.unshift({ ...p, age: 0 });
                if (trail.length > 24) trail.length = 24;
                wake();
            },
            { passive: true }
        );
        addEventListener(
            'pointerdown',
            (e) => {
                const p = local(e);
                if (!p) return;
                clicks.unshift({ ...p, age: 0 });
                if (clicks.length > 4) clicks.length = 4;
                wake();
            },
            { passive: true }
        );
    }

    new ResizeObserver(resize).observe(host);
    new IntersectionObserver((entries) => {
        visible = entries.some((e) => e.isIntersecting);
        last = 0;
        if (visible) wake();
    }).observe(host);
    document.addEventListener('visibilitychange', () => {
        last = 0;
        wake();
    });

    resize();
})();
