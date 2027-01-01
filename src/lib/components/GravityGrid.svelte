<script lang="ts">
	import { onMount } from 'svelte';

	let canvas: HTMLCanvasElement | undefined = $state(undefined);

	const GRID_SIZE = 24;
	// Subtle, tight hover gravity well
	const RADIUS = 175;
	const RADIUS_SQ = RADIUS * RADIUS;
	const SIGMA_SQ_2 = 2 * 62 * 62;
	const MASS = 750;
	const SOFTENING = 2400;

	// Click gravitational-wave ripple (desktop)
	const RIPPLE_SPEED = 560; // px/s
	const RIPPLE_BAND = 72; // half-width of the wavefront ring
	const RIPPLE_AMP = 5.5; // peak radial displacement in px

	// Tuned mobile/touch ripple (softer, tighter, quicker falloff)
	const MOBILE_RIPPLE_BAND = 52;
	const MOBILE_RIPPLE_AMP = 3.8;
	const TOUCH_MOVE_THRESHOLD = 10; // px before treating gesture as scroll
	const TOUCH_HOLD_DELAY_MS = 80; // avoid twitching the grid on quick scroll flicks
	const TOUCH_HOLD_STRENGTH = 0.65;

	// Each live ripple redraws a large area, so end faint ones early and limit how many overlap
	const RIPPLE_MIN_FADE = 0.05;
	const MAX_RIPPLES = 4;

	// Press-and-hold charges the ripple linearly until CHARGE_MS; it fires on release
	const CHARGE_MS = 1500;
	const CHARGE_AMP_BOOST = 2; // full charge: 3x displacement
	const CHARGE_GLOW_BOOST = 0.5; // full charge: 1.5x ring brightness
	const CHARGE_WELL_BOOST = 1; // full charge: 2x well depth, shows the charge building

	// Cap to ~60fps so 120Hz/144Hz+ displays don't over-render the background
	const FRAME_INTERVAL = 1000 / 60;

	type Ripple = {
		x: number;
		y: number;
		radius: number;
		maxRadius: number;
		band: number;
		amp: number;
		glow: number;
		mobile: boolean;
	};

	// Redraw area in device pixels
	type Region = { x0: number; y0: number; x1: number; y1: number };

	function rippleFade(rip: Ripple) {
		const rawFade = Math.max(0, 1 - rip.radius / rip.maxRadius);
		return rip.mobile ? rawFade * rawFade : rawFade;
	}

	onMount(() => {
		if (!canvas) return;
		const ctx = canvas.getContext('2d', { alpha: true });
		if (!ctx) return;

		const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
		const coarsePointerQuery = window.matchMedia('(pointer: coarse)');
		const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

		let width = 0;
		let height = 0;
		let dpr = 1;
		let cols = 0;
		let rows = 0;
		let xs = new Float32Array(0);
		let ys = new Float32Array(0);
		let rowDirty = new Uint8Array(0);
		let colDirty = new Uint8Array(0);

		let baseStroke: CanvasGradient | string = 'rgba(255, 255, 255, 0.08)';

		let targetX = -9999;
		let targetY = -9999;
		let targetStrength = 0;

		let gx = -9999;
		let gy = -9999;
		let strength = 0;
		let pointerActive = false;

		let ripples: Ripple[] = [];
		let prevRegion: Region | null = null;

		let activeTouch: { id: number; startX: number; startY: number; moved: boolean } | null = null;
		let touchHoldTimer: ReturnType<typeof setTimeout> | null = null;

		let holdStart: number | null = null;

		let rafId: number | null = null;
		let lastTime = 0;
		let lastDrawTime = 0;

		function canAnimate() {
			return !reducedMotionQuery.matches && !document.hidden;
		}

		// 0 when not pressed, rising to 1 at full charge
		function holdCharge() {
			if (holdStart === null) return 0;
			return Math.min(1, (performance.now() - holdStart) / CHARGE_MS);
		}

		function canHover() {
			return !reducedMotionQuery.matches && !coarsePointerQuery.matches;
		}

		function rebuildBaseStroke() {
			if (!ctx || height <= 0) return;
			const isDark = darkQuery.matches;
			const rgb = isDark ? '255, 255, 255' : '0, 0, 0';
			const alpha = isDark ? 0.08 : 0.09;
			const grad = ctx.createLinearGradient(0, 0, 0, height);
			grad.addColorStop(0, `rgba(${rgb}, ${alpha})`);
			grad.addColorStop(0.75, `rgba(${rgb}, ${alpha})`);
			grad.addColorStop(1, `rgba(${rgb}, 0)`);
			baseStroke = grad;
		}

		function resetRestPositions() {
			for (let r = 0; r < rows; r++) {
				const by = r * GRID_SIZE + 0.5;
				const off = r * cols;
				for (let c = 0; c < cols; c++) {
					xs[off + c] = c * GRID_SIZE + 0.5;
					ys[off + c] = by;
				}
			}
			rowDirty.fill(0);
			colDirty.fill(0);
		}

		function resize() {
			if (!canvas || !ctx) return;
			dpr = Math.min(window.devicePixelRatio || 1, 2);
			width = window.innerWidth;
			height = window.innerHeight;
			canvas.width = Math.round(width * dpr);
			canvas.height = Math.round(height * dpr);
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

			cols = Math.ceil(width / GRID_SIZE) + 2;
			rows = Math.ceil(height / GRID_SIZE) + 2;
			const count = cols * rows;
			xs = new Float32Array(count);
			ys = new Float32Array(count);
			rowDirty = new Uint8Array(rows);
			colDirty = new Uint8Array(cols);

			rebuildBaseStroke();
			draw(true);
		}

		function clearTouchHoldTimer() {
			if (touchHoldTimer !== null) {
				clearTimeout(touchHoldTimer);
				touchHoldTimer = null;
			}
		}

		function computeGrid() {
			resetRestPositions();

			const wellActive = strength > 0.002 && canAnimate();
			const hasRipples = ripples.length > 0 && canAnimate();

			if (wellActive) {
				const effMass = MASS * strength;
				const minC = Math.max(0, Math.floor((gx - RADIUS) / GRID_SIZE));
				const maxC = Math.min(cols - 1, Math.ceil((gx + RADIUS) / GRID_SIZE));
				const minR = Math.max(0, Math.floor((gy - RADIUS) / GRID_SIZE));
				const maxR = Math.min(rows - 1, Math.ceil((gy + RADIUS) / GRID_SIZE));

				for (let r = minR; r <= maxR; r++) {
					const baseY = r * GRID_SIZE;
					const off = r * cols;
					for (let c = minC; c <= maxC; c++) {
						const baseX = c * GRID_SIZE;
						const dx = gx - baseX;
						const dy = gy - baseY;
						const distSq = dx * dx + dy * dy;
						if (distSq < RADIUS_SQ) {
							const falloff = Math.exp(-distSq / SIGMA_SQ_2);
							const pull = (effMass * falloff) / (distSq + SOFTENING);
							const idx = off + c;
							xs[idx] += dx * pull;
							ys[idx] += dy * pull;
							rowDirty[r] = 1;
							colDirty[c] = 1;
						}
					}
				}
			}

			if (hasRipples) {
				for (let i = 0; i < ripples.length; i++) {
					const rip = ripples[i];
					const outerR = rip.radius + rip.band;
					const innerR = Math.max(0, rip.radius - rip.band);
					const outerRSq = outerR * outerR;
					const innerRSq = innerR * innerR;
					const fade = rippleFade(rip);

					const minC = Math.max(0, Math.floor((rip.x - outerR) / GRID_SIZE));
					const maxC = Math.min(cols - 1, Math.ceil((rip.x + outerR) / GRID_SIZE));
					const minR = Math.max(0, Math.floor((rip.y - outerR) / GRID_SIZE));
					const maxR = Math.min(rows - 1, Math.ceil((rip.y + outerR) / GRID_SIZE));

					for (let r = minR; r <= maxR; r++) {
						const baseY = r * GRID_SIZE;
						const ry = baseY - rip.y;
						const rySq = ry * ry;
						const off = r * cols;
						for (let c = minC; c <= maxC; c++) {
							const baseX = c * GRID_SIZE;
							const rx = baseX - rip.x;
							const distSq = rx * rx + rySq;
							if (distSq >= outerRSq || distSq <= innerRSq || distSq < 0.001) continue;

							const dist = Math.sqrt(distSq);
							const u = (dist - rip.radius) / rip.band;
							const disp = rip.amp * Math.exp(-u * u * 4.5) * fade;
							const inv = disp / dist;
							const idx = off + c;
							xs[idx] += rx * inv;
							ys[idx] += ry * inv;
							rowDirty[r] = 1;
							colDirty[c] = 1;
						}
					}
				}
			}
		}

		function traceLines(minCol: number, maxCol: number, minRow: number, maxRow: number) {
			if (!ctx) return;

			// Single straight segment for flat rows/cols, smooth quadratic curves only where displaced
			for (let r = minRow; r <= maxRow; r++) {
				if (!rowDirty[r]) {
					const y = r * GRID_SIZE + 0.5;
					ctx.moveTo(minCol * GRID_SIZE + 0.5, y);
					ctx.lineTo(maxCol * GRID_SIZE + 0.5, y);
					continue;
				}
				const off = r * cols;
				ctx.moveTo(xs[off + minCol], ys[off + minCol]);
				for (let c = minCol + 1; c < maxCol; c++) {
					const idx = off + c;
					const nextIdx = idx + 1;
					ctx.quadraticCurveTo(
						xs[idx],
						ys[idx],
						(xs[idx] + xs[nextIdx]) * 0.5,
						(ys[idx] + ys[nextIdx]) * 0.5
					);
				}
				ctx.lineTo(xs[off + maxCol], ys[off + maxCol]);
			}

			for (let c = minCol; c <= maxCol; c++) {
				if (!colDirty[c]) {
					const x = c * GRID_SIZE + 0.5;
					ctx.moveTo(x, minRow * GRID_SIZE + 0.5);
					ctx.lineTo(x, maxRow * GRID_SIZE + 0.5);
					continue;
				}
				ctx.moveTo(xs[minRow * cols + c], ys[minRow * cols + c]);
				for (let r = minRow + 1; r < maxRow; r++) {
					const idx = r * cols + c;
					const nextIdx = (r + 1) * cols + c;
					ctx.quadraticCurveTo(
						xs[idx],
						ys[idx],
						(xs[idx] + xs[nextIdx]) * 0.5,
						(ys[idx] + ys[nextIdx]) * 0.5
					);
				}
				ctx.lineTo(xs[maxRow * cols + c], ys[maxRow * cols + c]);
			}
		}

		// Trace only grid segments that actually intersect a ripple annulus [innerR, outerR]
		function traceRing(cx: number, cy: number, innerR: number, outerR: number) {
			if (!ctx) return;
			const minCol = Math.max(0, Math.floor((cx - outerR) / GRID_SIZE));
			const maxCol = Math.min(cols - 1, Math.ceil((cx + outerR) / GRID_SIZE));
			const minRow = Math.max(0, Math.floor((cy - outerR) / GRID_SIZE));
			const maxRow = Math.min(rows - 1, Math.ceil((cy + outerR) / GRID_SIZE));
			if (maxCol <= minCol || maxRow <= minRow) return;

			const padOuterSq = (outerR + GRID_SIZE) * (outerR + GRID_SIZE);
			const padInner = Math.max(0, innerR - GRID_SIZE);
			const padInnerSq = padInner * padInner;

			for (let r = minRow; r <= maxRow; r++) {
				const ry = r * GRID_SIZE - cy;
				const rySq = ry * ry;
				const off = r * cols;
				for (let c = minCol; c < maxCol; c++) {
					const rx = c * GRID_SIZE - cx;
					const dSq = rx * rx + rySq;
					if (dSq <= padOuterSq && dSq >= padInnerSq) {
						ctx.moveTo(xs[off + c], ys[off + c]);
						ctx.lineTo(xs[off + c + 1], ys[off + c + 1]);
					}
				}
			}

			for (let c = minCol; c <= maxCol; c++) {
				const rx = c * GRID_SIZE - cx;
				const rxSq = rx * rx;
				for (let r = minRow; r < maxRow; r++) {
					const ry = r * GRID_SIZE - cy;
					const dSq = rxSq + ry * ry;
					if (dSq <= padOuterSq && dSq >= padInnerSq) {
						const idx = r * cols + c;
						ctx.moveTo(xs[idx], ys[idx]);
						ctx.lineTo(xs[idx + cols], ys[idx + cols]);
					}
				}
			}
		}

		// Bounding box of everything currently displaced, or null when the grid is at rest
		function activeRegion(): Region | null {
			if (!canvas || !canAnimate()) return null;
			let x0 = Infinity;
			let y0 = Infinity;
			let x1 = -Infinity;
			let y1 = -Infinity;
			const include = (x: number, y: number, r: number) => {
				x0 = Math.min(x0, x - r);
				y0 = Math.min(y0, y - r);
				x1 = Math.max(x1, x + r);
				y1 = Math.max(y1, y + r);
			};
			// A displaced intersection also bends the line segments up to one cell away
			const pad = GRID_SIZE * 1.5;
			if (strength > 0.002) include(gx, gy, RADIUS + pad);
			for (const rip of ripples) include(rip.x, rip.y, rip.radius + rip.band + pad);

			const region = {
				x0: Math.max(0, Math.floor(x0 * dpr)),
				y0: Math.max(0, Math.floor(y0 * dpr)),
				x1: Math.min(canvas.width, Math.ceil(x1 * dpr)),
				y1: Math.min(canvas.height, Math.ceil(y1 * dpr))
			};
			return region.x1 > region.x0 && region.y1 > region.y0 ? region : null;
		}

		// Redraws only what moved since the last frame, unless `full` is set
		function draw(full = false) {
			if (!ctx || !canvas) return;
			const current = activeRegion();
			let region: Region | null;
			if (full) {
				region = { x0: 0, y0: 0, x1: canvas.width, y1: canvas.height };
			} else if (current && prevRegion) {
				region = {
					x0: Math.min(current.x0, prevRegion.x0),
					y0: Math.min(current.y0, prevRegion.y0),
					x1: Math.max(current.x1, prevRegion.x1),
					y1: Math.max(current.y1, prevRegion.y1)
				};
			} else {
				region = current ?? prevRegion;
			}
			prevRegion = current;
			if (!region) return;

			ctx.save();
			// Clip on whole device pixels: a fractional edge would leave visible seams
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.beginPath();
			ctx.rect(region.x0, region.y0, region.x1 - region.x0, region.y1 - region.y0);
			ctx.clip();
			ctx.clearRect(region.x0, region.y0, region.x1 - region.x0, region.y1 - region.y0);
			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			paint(region);
			ctx.restore();
		}

		function paint(region: Region) {
			if (!ctx) return;
			computeGrid();

			const isDark = darkQuery.matches;

			// Base grid with baked vertical fade, traced one cell past the clipped region
			const cell = GRID_SIZE * dpr;
			ctx.beginPath();
			traceLines(
				Math.max(0, Math.floor(region.x0 / cell) - 1),
				Math.min(cols - 1, Math.ceil(region.x1 / cell) + 1),
				Math.max(0, Math.floor(region.y0 / cell) - 1),
				Math.min(rows - 1, Math.ceil(region.y1 / cell) + 1)
			);
			ctx.strokeStyle = baseStroke;
			ctx.lineWidth = 1;
			ctx.stroke();

			if (!canAnimate()) return;

			// Brighter white/ink ring illuminating only the grid segments inside each ripple band
			for (let i = 0; i < ripples.length; i++) {
				const rip = ripples[i];
				const outerR = rip.radius + rip.band;
				const innerR = Math.max(0, rip.radius - rip.band);
				const fade = rippleFade(rip);
				if (outerR <= 1) continue;

				const maxAlpha = rip.mobile ? (isDark ? 0.22 : 0.16) : isDark ? 0.36 : 0.24;
				const peakAlpha = maxAlpha * fade * rip.glow;
				const rgb = isDark ? '255, 255, 255' : '0, 0, 0';
				const grad = ctx.createRadialGradient(rip.x, rip.y, innerR, rip.x, rip.y, outerR);
				const midStop = (rip.radius - innerR) / Math.max(1, outerR - innerR);

				grad.addColorStop(0, `rgba(${rgb}, 0)`);
				grad.addColorStop(
					Math.min(0.99, Math.max(0.01, midStop)),
					`rgba(${rgb}, ${peakAlpha.toFixed(3)})`
				);
				grad.addColorStop(1, `rgba(${rgb}, 0)`);

				ctx.beginPath();
				traceRing(rip.x, rip.y, innerR, outerR);
				ctx.strokeStyle = grad;
				ctx.lineWidth = 1;
				ctx.stroke();
			}
		}

		function tick(now: number) {
			if (document.hidden) {
				rafId = null;
				lastTime = 0;
				lastDrawTime = 0;
				return;
			}

			if (lastDrawTime && now - lastDrawTime < FRAME_INTERVAL - 1) {
				rafId = requestAnimationFrame(tick);
				return;
			}
			lastDrawTime = now;

			const dt = lastTime ? Math.min((now - lastTime) / 1000, 0.05) : 1 / 60;
			lastTime = now;

			const posEase = 1 - Math.exp(-12 * dt);
			const strengthEase = 1 - Math.exp(-8 * dt);

			gx += (targetX - gx) * posEase;
			gy += (targetY - gy) * posEase;
			const charge = holdCharge();
			const wellStrength = targetStrength * (1 + CHARGE_WELL_BOOST * charge);
			strength += (wellStrength - strength) * strengthEase;

			for (let i = ripples.length - 1; i >= 0; i--) {
				ripples[i].radius += RIPPLE_SPEED * dt;
				if (rippleFade(ripples[i]) < RIPPLE_MIN_FADE) {
					ripples.splice(i, 1);
				}
			}

			draw();

			const settled =
				ripples.length === 0 &&
				(holdStart === null || charge === 1) &&
				Math.abs(targetX - gx) < 0.1 &&
				Math.abs(targetY - gy) < 0.1 &&
				Math.abs(wellStrength - strength) < 0.002;

			if (settled) {
				gx = targetX;
				gy = targetY;
				strength = wellStrength;
				draw();
				rafId = null;
				lastTime = 0;
				lastDrawTime = 0;
			} else {
				rafId = requestAnimationFrame(tick);
			}
		}

		function schedule() {
			if (rafId === null && canAnimate()) {
				lastTime = 0;
				lastDrawTime = 0;
				rafId = requestAnimationFrame(tick);
			}
		}

		function spawnRipple(x: number, y: number, mobile: boolean, charge = 0) {
			const band = mobile ? MOBILE_RIPPLE_BAND : RIPPLE_BAND;
			const amp = (mobile ? MOBILE_RIPPLE_AMP : RIPPLE_AMP) * (1 + CHARGE_AMP_BOOST * charge);
			const maxX = Math.max(x, width - x);
			const maxY = Math.max(y, height - y);
			if (ripples.length >= MAX_RIPPLES) ripples.shift();
			ripples.push({
				x,
				y,
				radius: 0,
				maxRadius: Math.hypot(maxX, maxY) + band,
				band,
				amp,
				glow: 1 + CHARGE_GLOW_BOOST * charge,
				mobile
			});
			schedule();
		}

		function onPointerMove(e: PointerEvent) {
			if (e.pointerType === 'touch') {
				if (activeTouch && activeTouch.id === e.pointerId && !activeTouch.moved) {
					if (
						Math.hypot(e.clientX - activeTouch.startX, e.clientY - activeTouch.startY) >
						TOUCH_MOVE_THRESHOLD
					) {
						activeTouch.moved = true;
						holdStart = null;
						clearTouchHoldTimer();
						if (targetStrength > 0) {
							targetStrength = 0;
							schedule();
						}
					}
				}
				return;
			}
			// The release can get lost, e.g. to a context menu
			if (e.buttons === 0) holdStart = null;
			if (!canHover()) return;
			if (!pointerActive) {
				gx = e.clientX;
				gy = e.clientY;
				pointerActive = true;
			}
			targetX = e.clientX;
			targetY = e.clientY;
			targetStrength = 1;
			schedule();
		}

		function onPointerDown(e: PointerEvent) {
			if (!canAnimate()) return;
			if (e.pointerType === 'touch') {
				clearTouchHoldTimer();
				holdStart = performance.now();
				activeTouch = { id: e.pointerId, startX: e.clientX, startY: e.clientY, moved: false };
				const x = e.clientX;
				const y = e.clientY;
				const id = e.pointerId;
				// Gently bend the grid only if the finger stays still past a brief hold delay
				touchHoldTimer = setTimeout(() => {
					touchHoldTimer = null;
					if (!activeTouch || activeTouch.id !== id || activeTouch.moved || !canAnimate()) return;
					gx = x;
					gy = y;
					targetX = x;
					targetY = y;
					targetStrength = TOUCH_HOLD_STRENGTH;
					schedule();
				}, TOUCH_HOLD_DELAY_MS);
				return;
			}
			// Other buttons open menus or scroll, so they do not charge
			if (e.button !== 0) {
				spawnRipple(e.clientX, e.clientY, false);
				return;
			}
			holdStart = performance.now();
			schedule();
		}

		function onPointerUp(e: PointerEvent) {
			if (e.pointerType !== 'touch') {
				if (holdStart === null) return;
				const charge = holdCharge();
				holdStart = null;
				if (canAnimate()) spawnRipple(e.clientX, e.clientY, false, charge);
				return;
			}
			if (!activeTouch || activeTouch.id !== e.pointerId) return;
			const charge = holdCharge();
			holdStart = null;
			const wasTap = !activeTouch.moved;
			activeTouch = null;
			clearTouchHoldTimer();
			if (targetStrength > 0) {
				targetStrength = 0;
				schedule();
			}
			if (wasTap && canAnimate()) {
				spawnRipple(e.clientX, e.clientY, true, charge);
			}
		}

		function onPointerCancel(e: PointerEvent) {
			if (e.pointerType !== 'touch') {
				holdStart = null;
				schedule();
				return;
			}
			if (!activeTouch || activeTouch.id !== e.pointerId) return;
			holdStart = null;
			activeTouch = null;
			clearTouchHoldTimer();
			if (targetStrength > 0) {
				targetStrength = 0;
				schedule();
			}
		}

		function onPointerLeave() {
			pointerActive = false;
			holdStart = null;
			targetStrength = 0;
			schedule();
		}

		function onVisibilityChange() {
			if (document.hidden) {
				holdStart = null;
				clearTouchHoldTimer();
				activeTouch = null;
				if (rafId !== null) {
					cancelAnimationFrame(rafId);
					rafId = null;
					lastTime = 0;
					lastDrawTime = 0;
				}
			} else if (!document.hidden && (ripples.length > 0 || strength > 0.002)) {
				schedule();
			}
		}

		function onThemeOrMotionChange() {
			rebuildBaseStroke();
			if (!canAnimate()) {
				holdStart = null;
				clearTouchHoldTimer();
				activeTouch = null;
				if (rafId !== null) {
					cancelAnimationFrame(rafId);
					rafId = null;
				}
				strength = 0;
				targetStrength = 0;
				ripples = [];
			} else if (!canHover() && !activeTouch) {
				strength = 0;
				targetStrength = 0;
			}
			draw(true);
		}

		resize();

		window.addEventListener('resize', resize, { passive: true });
		window.addEventListener('pointermove', onPointerMove, { passive: true });
		window.addEventListener('pointerdown', onPointerDown, { passive: true });
		window.addEventListener('pointerup', onPointerUp, { passive: true });
		window.addEventListener('pointercancel', onPointerCancel, { passive: true });
		document.documentElement.addEventListener('pointerleave', onPointerLeave, { passive: true });
		document.addEventListener('visibilitychange', onVisibilityChange);
		darkQuery.addEventListener('change', onThemeOrMotionChange);
		reducedMotionQuery.addEventListener('change', onThemeOrMotionChange);
		coarsePointerQuery.addEventListener('change', onThemeOrMotionChange);

		return () => {
			clearTouchHoldTimer();
			if (rafId !== null) cancelAnimationFrame(rafId);
			window.removeEventListener('resize', resize);
			window.removeEventListener('pointermove', onPointerMove);
			window.removeEventListener('pointerdown', onPointerDown);
			window.removeEventListener('pointerup', onPointerUp);
			window.removeEventListener('pointercancel', onPointerCancel);
			document.documentElement.removeEventListener('pointerleave', onPointerLeave);
			document.removeEventListener('visibilitychange', onVisibilityChange);
			darkQuery.removeEventListener('change', onThemeOrMotionChange);
			reducedMotionQuery.removeEventListener('change', onThemeOrMotionChange);
			coarsePointerQuery.removeEventListener('change', onThemeOrMotionChange);
		};
	});
</script>

<canvas
	bind:this={canvas}
	aria-hidden="true"
	class="pointer-events-none fixed inset-0 h-full w-full"
></canvas>
