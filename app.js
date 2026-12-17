"use strict";

// ---------------------------------------------------------------------------
// Instruments (top to bottom, like drum notation)
// ---------------------------------------------------------------------------
const INSTRUMENTS = [
	{ id: "crash",  name: "Crash",           color: "#f5c542" },
	{ id: "ride",   name: "Ride",            color: "#e0a63a" },
	{ id: "hho",    name: "Hi-Hat (Open)",   color: "#6fe3c1" },
	{ id: "hhc",    name: "Hi-Hat (Closed)", color: "#3cc7e0" },
	{ id: "tom1",   name: "Tom 1",           color: "#b48cff" },
	{ id: "tom2",   name: "Tom 2",           color: "#9a70f0" },
	{ id: "ftom",   name: "Floor Tom",       color: "#7b55d6" },
	{ id: "snare",  name: "Snare",           color: "#ff7a59" },
	{ id: "kick",   name: "Bass Drum",       color: "#ff4d6d" },
];
const STEP_OPTIONS = [4, 8, 12, 16];
const STORAGE_KEY = "beatgrid.song.v1";
const BPM_MIN = 30, BPM_MAX = 300;

// ---------------------------------------------------------------------------
// Song model: { bpm, bars: [ { steps, grid: { [instId]: bool[steps] } } ] }
// ---------------------------------------------------------------------------
function emptyBar(steps = 16) {
	const grid = {};
	for (const inst of INSTRUMENTS) grid[inst.id] = new Array(steps).fill(false);
	return { steps, grid };
}

function defaultSong() {
	const bar = emptyBar(16);
	const on = (id, steps) => steps.forEach(s => (bar.grid[id][s] = true));
	on("crash", [0]);
	on("hhc", [2, 4, 6, 8, 10, 12]);
	on("hho", [14]);
	on("kick", [0, 7, 8, 10]);
	on("snare", [4, 12]);
	return { bpm: 100, bars: [bar] };
}

function loadSong() {
	try {
		const raw = JSON.parse(localStorage.getItem(STORAGE_KEY));
		if (!raw || !Array.isArray(raw.bars) || !raw.bars.length) return defaultSong();
		const bars = raw.bars.map(b => {
			const steps = STEP_OPTIONS.includes(b.steps) ? b.steps : 16;
			const bar = emptyBar(steps);
			for (const inst of INSTRUMENTS) {
				const src = b.grid && b.grid[inst.id];
				if (Array.isArray(src)) for (let s = 0; s < steps; s++) bar.grid[inst.id][s] = !!src[s];
			}
			return bar;
		});
		return { bpm: clampBpm(raw.bpm), bars };
	} catch {
		return defaultSong();
	}
}

let saveTimer = null;
function save() {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => {
		try { localStorage.setItem(STORAGE_KEY, JSON.stringify(song)); } catch {}
	}, 150);
}

function clampBpm(v) {
	v = Math.round(Number(v));
	if (!Number.isFinite(v)) return 100;
	return Math.min(BPM_MAX, Math.max(BPM_MIN, v));
}

// Remap hits proportionally when a bar's resolution changes, so the pattern isn't wiped.
function resizeBar(bar, newSteps) {
	if (bar.steps === newSteps) return;
	const old = bar.steps;
	for (const inst of INSTRUMENTS) {
		const src = bar.grid[inst.id];
		const dst = new Array(newSteps).fill(false);
		src.forEach((v, i) => {
			if (v) dst[Math.min(newSteps - 1, Math.round(i * newSteps / old))] = true;
		});
		bar.grid[inst.id] = dst;
	}
	bar.steps = newSteps;
}

let song = loadSong();

// ---------------------------------------------------------------------------
// Audio: all sounds synthesized with Web Audio (no sample files needed)
// ---------------------------------------------------------------------------
let ctx = null, master = null, noiseBuf = null;
let OUT = null; // where voices connect: master for previews, a per-playback bus for the sequencer
const NOISE_SECONDS = 3;
let openHat = null; // { choke: GainNode, start, end } for hi-hat choking

function ensureAudio() {
	if (!ctx) {
		ctx = new (window.AudioContext || window.webkitAudioContext)();
		const comp = ctx.createDynamicsCompressor();
		comp.threshold.value = -10;
		comp.ratio.value = 4;
		master = ctx.createGain();
		master.gain.value = volume();
		master.connect(comp);
		comp.connect(ctx.destination);

		noiseBuf = ctx.createBuffer(1, ctx.sampleRate * NOISE_SECONDS, ctx.sampleRate);
		const d = noiseBuf.getChannelData(0);
		for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
	}
	if (ctx.state === "suspended") ctx.resume();
	return ctx;
}

function volume() {
	const v = Number(document.getElementById("vol").value) / 100;
	return v * v; // perceptual-ish curve
}

// Exponential attack/decay envelope on a fresh gain node.
function envGain(t, peak, decay, attack = 0.002) {
	const g = ctx.createGain();
	g.gain.setValueAtTime(0.0001, t);
	g.gain.exponentialRampToValueAtTime(peak, t + attack);
	g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
	return g;
}

function noiseSrc(t, dur) {
	const s = ctx.createBufferSource();
	s.buffer = noiseBuf;
	// random offset so repeated hits don't sound identical
	s.start(t, Math.random() * Math.max(0, NOISE_SECONDS - dur - 0.1), dur + 0.05);
	return s;
}

function oscSrc(type, freq, t, dur) {
	const o = ctx.createOscillator();
	o.type = type;
	o.frequency.setValueAtTime(freq, t);
	o.start(t);
	o.stop(t + dur + 0.05);
	return o;
}

function filter(type, freq, Q = 1) {
	const f = ctx.createBiquadFilter();
	f.type = type;
	f.frequency.value = freq;
	f.Q.value = Q;
	return f;
}

// Bank of inharmonic square waves: the classic metallic cymbal/hat source.
function metallic(t, fundamental, dur) {
	const mix = ctx.createGain();
	mix.gain.value = 0.18;
	for (const r of [2, 3, 4.16, 5.43, 6.79, 8.21]) {
		oscSrc("square", fundamental * r, t, dur).connect(mix);
	}
	return mix;
}

// Chain helper: a -> b -> c ... returns last node
function chain(...nodes) {
	for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
	return nodes[nodes.length - 1];
}

function chokeOpenHat(t) {
	if (openHat && t > openHat.start && t < openHat.end) {
		openHat.choke.gain.setValueAtTime(1, t);
		openHat.choke.gain.setTargetAtTime(0, t, 0.008);
	}
	openHat = null;
}

const VOICES = {
	kick(t) {
		const o = oscSrc("sine", 150, t, 0.5);
		o.frequency.exponentialRampToValueAtTime(42, t + 0.13);
		chain(o, envGain(t, 1.0, 0.45), OUT);
		// beater click
		chain(noiseSrc(t, 0.02), filter("lowpass", 3500), envGain(t, 0.35, 0.015), OUT);
	},

	snare(t) {
		chain(noiseSrc(t, 0.25), filter("highpass", 1400), envGain(t, 0.5, 0.2), OUT);
		chain(noiseSrc(t, 0.15), filter("bandpass", 3500, 0.8), envGain(t, 0.3, 0.12), OUT);
		const body = oscSrc("triangle", 200, t, 0.15);
		body.frequency.exponentialRampToValueAtTime(165, t + 0.1);
		chain(body, envGain(t, 0.45, 0.1), OUT);
		chain(oscSrc("triangle", 330, t, 0.1), envGain(t, 0.25, 0.06), OUT);
	},

	hhc(t) {
		chokeOpenHat(t);
		chain(metallic(t, 40, 0.1), filter("bandpass", 10000, 1.2), filter("highpass", 7000),
			envGain(t, 0.85, 0.05), OUT);
		chain(noiseSrc(t, 0.08), filter("highpass", 8000), envGain(t, 0.2, 0.04), OUT);
	},

	hho(t) {
		chokeOpenHat(t);
		const dur = 0.55;
		const choke = ctx.createGain();
		choke.connect(OUT);
		chain(metallic(t, 40, dur), filter("bandpass", 10000, 1.2), filter("highpass", 7000),
			envGain(t, 0.8, dur, 0.004), choke);
		chain(noiseSrc(t, dur), filter("highpass", 8000), envGain(t, 0.18, dur * 0.8, 0.004), choke);
		openHat = { choke, start: t, end: t + dur + 0.05 };
	},

	tom1(t) { tom(t, 210, 0.42); },
	tom2(t) { tom(t, 155, 0.5); },
	ftom(t) { tom(t, 98, 0.7); },

	crash(t) {
		const dur = 1.8;
		chain(noiseSrc(t, dur), filter("highpass", 4500), envGain(t, 0.45, dur, 0.003), OUT);
		chain(metallic(t, 63, dur), filter("bandpass", 6500, 0.7), filter("highpass", 3000),
			envGain(t, 0.35, dur * 0.85, 0.003), OUT);
		chain(noiseSrc(t, 0.08), filter("bandpass", 3000, 0.8), envGain(t, 0.3, 0.06), OUT);
	},

	ride(t) {
		const dur = 1.0;
		chain(metallic(t, 92, dur), filter("bandpass", 7500, 2.5), filter("highpass", 4000),
			envGain(t, 0.9, dur, 0.001), OUT);
		// stick "ping"
		chain(oscSrc("sine", 3100, t, 0.3), envGain(t, 0.08, 0.25, 0.001), OUT);
		chain(noiseSrc(t, 0.4), filter("highpass", 9000), envGain(t, 0.1, 0.3), OUT);
	},
};

function tom(t, freq, decay) {
	const o = oscSrc("sine", freq * 1.45, t, decay);
	o.frequency.exponentialRampToValueAtTime(freq, t + 0.09);
	chain(o, envGain(t, 0.9, decay), OUT);
	const o2 = oscSrc("triangle", freq * 2.2, t, decay * 0.4);
	o2.frequency.exponentialRampToValueAtTime(freq * 1.5, t + 0.08);
	chain(o2, envGain(t, 0.12, decay * 0.3), OUT);
	chain(noiseSrc(t, 0.05), filter("lowpass", 2500), envGain(t, 0.25, 0.035), OUT);
}

function trigger(id) {
	ensureAudio();
	OUT = master;
	VOICES[id](ctx.currentTime + 0.005);
}

// ---------------------------------------------------------------------------
// Scheduler: lookahead loop on the audio clock (tight timing, no jitter)
// ---------------------------------------------------------------------------
const LOOKAHEAD_MS = 25;
const SCHEDULE_AHEAD = 0.1;

const play = { on: false, bar: 0, step: 0, next: 0, timer: null, queue: [], shown: null };

function stepDuration(bar) {
	// A bar is always 4 quarter notes; BPM counts quarter notes.
	return (60 / song.bpm) * 4 / bar.steps;
}

function tick() {
	const now = ctx.currentTime;
	// If the tab was throttled and we fell way behind, skip ahead instead of
	// blasting every missed note at once.
	if (play.next < now - 0.2) play.next = now + 0.05;

	while (play.next < now + SCHEDULE_AHEAD) {
		if (play.bar >= song.bars.length) { play.bar = 0; play.step = 0; }
		const bar = song.bars[play.bar];
		if (play.step >= bar.steps) { advanceBar(); continue; }

		OUT = play.bus;
		for (const inst of INSTRUMENTS) {
			if (bar.grid[inst.id][play.step]) VOICES[inst.id](play.next);
		}
		play.queue.push({ time: play.next, bar: play.bar, step: play.step });

		play.next += stepDuration(bar);
		play.step++;
		if (play.step >= bar.steps) advanceBar();
	}
}

function advanceBar() {
	play.step = 0;
	play.bar = (play.bar + 1) % song.bars.length;
}

function draw() {
	if (!play.on) return;
	const now = ctx.currentTime;
	let cur = null;
	while (play.queue.length && play.queue[0].time <= now) cur = play.queue.shift();
	if (cur) showPlayhead(cur.bar, cur.step);
	requestAnimationFrame(draw);
}

function startPlayback() {
	ensureAudio();
	play.on = true;
	play.bar = 0;
	play.step = 0;
	play.queue = [];
	play.next = ctx.currentTime + 0.06;
	play.bus = ctx.createGain();
	play.bus.connect(master);
	openHat = null;
	tick();
	play.timer = setInterval(tick, LOOKAHEAD_MS);
	requestAnimationFrame(draw);
	updatePlayButton();
}

function stopPlayback() {
	play.on = false;
	clearInterval(play.timer);
	play.queue = [];
	// Fade out the playback bus so notes already scheduled ahead don't sound after Stop.
	const bus = play.bus, t = ctx.currentTime;
	bus.gain.setValueAtTime(1, t);
	bus.gain.setTargetAtTime(0, t, 0.015);
	setTimeout(() => bus.disconnect(), 2500);
	openHat = null;
	clearPlayhead();
	updatePlayButton();
}

function togglePlayback() { play.on ? stopPlayback() : startPlayback(); }

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------
const $ = id => document.getElementById(id);
const barsEl = $("bars");
let columnEls = []; // columnEls[bar][step] = [cell elements + ruler label]
let barEls = [];

function subLabels(steps) {
	switch (steps) {
		case 4:  return [""];
		case 8:  return ["", "&"];
		case 12: return ["", "trip", "let"];
		default: return ["", "e", "&", "a"];
	}
}

function render() {
	barsEl.textContent = "";
	columnEls = [];
	barEls = [];

	song.bars.forEach((bar, b) => {
		const per = bar.steps / 4;
		const cols = Array.from({ length: bar.steps }, () => []);

		const section = document.createElement("section");
		section.className = "bar";

		// --- header ---
		const head = document.createElement("div");
		head.className = "bar-head";
		head.innerHTML = `<span class="bar-title">Bar ${b + 1}</span><span class="seg-label">Steps</span>`;

		const seg = document.createElement("div");
		seg.className = "seg";
		for (const n of STEP_OPTIONS) {
			const btn = document.createElement("button");
			btn.textContent = n;
			btn.title = { 4: "Quarter notes", 8: "Eighth notes", 12: "Eighth-note triplets", 16: "Sixteenth notes" }[n];
			if (n === bar.steps) btn.classList.add("active");
			btn.onclick = () => { resizeBar(bar, n); save(); render(); };
			seg.appendChild(btn);
		}
		head.appendChild(seg);

		head.appendChild(actionBtn("Clone", "Duplicate this bar after it", () => cloneBar(b)));
		head.appendChild(actionBtn("Clear", "Remove all hits in this bar", () => clearBar(b)));
		const del = actionBtn("Delete", "Delete this bar", () => deleteBar(b), true);
		del.disabled = song.bars.length <= 1;
		head.appendChild(del);
		section.appendChild(head);

		// --- grid ---
		const scroll = document.createElement("div");
		scroll.className = "scroll";
		const grid = document.createElement("div");
		grid.className = "grid";
		grid.style.setProperty("--per", per);

		// ruler row
		const ruler = document.createElement("div");
		ruler.className = "row ruler";
		ruler.appendChild(document.createElement("div"));
		const rCells = document.createElement("div");
		rCells.className = "cells";
		const subs = subLabels(bar.steps);
		for (let beat = 0; beat < 4; beat++) {
			const bEl = document.createElement("div");
			bEl.className = "beat";
			for (let k = 0; k < per; k++) {
				const s = beat * per + k;
				const span = document.createElement("span");
				span.textContent = k === 0 ? beat + 1 : subs[k];
				if (k === 0) span.className = "b";
				bEl.appendChild(span);
				cols[s].push(span);
			}
			rCells.appendChild(bEl);
		}
		ruler.appendChild(rCells);
		grid.appendChild(ruler);

		// instrument rows
		INSTRUMENTS.forEach((inst, i) => {
			const row = document.createElement("div");
			row.className = "row";
			row.style.setProperty("--c", inst.color);

			const label = document.createElement("button");
			label.className = "inst";
			label.title = `Preview ${inst.name}`;
			label.innerHTML = `<i></i>${inst.name}`;
			label.onclick = () => trigger(inst.id);
			row.appendChild(label);

			const cells = document.createElement("div");
			cells.className = "cells";
			for (let beat = 0; beat < 4; beat++) {
				const bEl = document.createElement("div");
				bEl.className = "beat";
				for (let k = 0; k < per; k++) {
					const s = beat * per + k;
					const cell = document.createElement("button");
					cell.className = "cell" + (bar.grid[inst.id][s] ? " on" : "");
					cell.dataset.b = b;
					cell.dataset.i = i;
					cell.dataset.s = s;
					cell.setAttribute("aria-label", `${inst.name}, bar ${b + 1}, step ${s + 1}`);
					bEl.appendChild(cell);
					cols[s].push(cell);
				}
				cells.appendChild(bEl);
			}
			row.appendChild(cells);
			grid.appendChild(row);
		});

		scroll.appendChild(grid);
		section.appendChild(scroll);
		barsEl.appendChild(section);
		columnEls.push(cols);
		barEls.push(section);
	});

	play.shown = null;
	if (play.on && play.lastShown) showPlayhead(play.lastShown.bar, play.lastShown.step);
}

function actionBtn(text, title, fn, danger = false) {
	const b = document.createElement("button");
	b.className = "btn" + (danger ? " danger" : "");
	b.textContent = text;
	b.title = title;
	b.onclick = fn;
	return b;
}

// --- bar operations ---
function cloneBar(b) {
	song.bars.splice(b + 1, 0, structuredClone(song.bars[b]));
	if (play.on && play.bar > b) play.bar++;
	shiftQueue(b, +1);
	save();
	render();
}

function clearBar(b) {
	const bar = song.bars[b];
	for (const inst of INSTRUMENTS) bar.grid[inst.id].fill(false);
	save();
	render();
}

function deleteBar(b) {
	if (song.bars.length <= 1) return;
	song.bars.splice(b, 1);
	if (play.on) {
		if (play.bar > b) play.bar--;
		else if (play.bar === b) play.step = 0; // continue with the bar that moved into this slot
		if (play.bar >= song.bars.length) { play.bar = 0; play.step = 0; }
	}
	play.queue = play.queue.filter(q => q.bar !== b);
	shiftQueue(b, -1);
	save();
	render();
}

// Keep pending playhead entries pointing at the right bar after insert/delete.
function shiftQueue(b, delta) {
	for (const q of play.queue) if (q.bar > b) q.bar += delta;
	if (play.lastShown && play.lastShown.bar > b) play.lastShown.bar += delta;
}

function addBar() {
	const last = song.bars[song.bars.length - 1];
	song.bars.push(emptyBar(last ? last.steps : 16));
	save();
	render();
	barEls[barEls.length - 1].scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// --- playhead ---
function showPlayhead(b, s) {
	const key = b + ":" + s;
	if (play.shown === key) return;
	clearPlayhead();
	play.shown = key;
	play.lastShown = { bar: b, step: s };
	const col = columnEls[b] && columnEls[b][s];
	if (!col) return;
	col.forEach(el => el.classList.add("now"));
	barEls[b].classList.add("playing");

	const bar = song.bars[b];
	const per = bar.steps / 4;
	$("pos").textContent = `Bar ${b + 1}/${song.bars.length} · Beat ${Math.floor(s / per) + 1}`;
}

function clearPlayhead() {
	document.querySelectorAll(".now").forEach(el => el.classList.remove("now"));
	document.querySelectorAll(".bar.playing").forEach(el => el.classList.remove("playing"));
	play.shown = null;
	if (!play.on) { play.lastShown = null; $("pos").textContent = "Stopped"; }
}

function updatePlayButton() {
	const btn = $("play");
	btn.textContent = play.on ? "■ Stop" : "▶ Play";
	btn.classList.toggle("on", play.on);
}

// --- painting cells (click or drag) ---
let paint = null; // { value, inst }

function setCell(cell, value) {
	const b = +cell.dataset.b, i = +cell.dataset.i, s = +cell.dataset.s;
	const bar = song.bars[b];
	if (!bar) return;
	bar.grid[INSTRUMENTS[i].id][s] = value;
	cell.classList.toggle("on", value);
	save();
}

barsEl.addEventListener("pointerdown", e => {
	const cell = e.target.closest(".cell");
	if (!cell || e.button !== 0) return;
	e.preventDefault();
	// release implicit touch capture so dragging reaches other cells
	if (cell.hasPointerCapture && cell.hasPointerCapture(e.pointerId)) cell.releasePointerCapture(e.pointerId);
	const value = !cell.classList.contains("on");
	paint = { value, inst: cell.dataset.i };
	setCell(cell, value);
	if (value && !play.on) trigger(INSTRUMENTS[+cell.dataset.i].id);
});

barsEl.addEventListener("pointerover", e => {
	if (!paint) return;
	const cell = e.target.closest(".cell");
	if (!cell || cell.dataset.i !== paint.inst) return; // paint along one instrument row
	if (cell.classList.contains("on") !== paint.value) setCell(cell, paint.value);
});

// keyboard activation (Enter/Space on a focused cell) — pointer clicks are handled above
barsEl.addEventListener("click", e => {
	const cell = e.target.closest(".cell");
	if (!cell || e.detail !== 0) return;
	const value = !cell.classList.contains("on");
	setCell(cell, value);
	if (value && !play.on) trigger(INSTRUMENTS[+cell.dataset.i].id);
});

window.addEventListener("pointerup", () => (paint = null));
window.addEventListener("pointercancel", () => (paint = null));

// --- transport & controls ---
function setBpm(v, { reflect = true } = {}) {
	song.bpm = clampBpm(v);
	if (reflect) $("bpm").value = song.bpm;
	$("bpmSlider").value = song.bpm;
	save();
}

$("play").onclick = togglePlayback;

$("bpm").addEventListener("input", e => {
	const v = Number(e.target.value);
	if (Number.isFinite(v) && v >= BPM_MIN && v <= BPM_MAX) setBpm(v, { reflect: false });
});
$("bpm").addEventListener("change", e => setBpm(e.target.value));
$("bpm").addEventListener("keydown", e => { if (e.key === "Enter") e.target.blur(); });
$("bpmSlider").addEventListener("input", e => setBpm(e.target.value));
$("bpmDown").onclick = () => setBpm(song.bpm - 1);
$("bpmUp").onclick = () => setBpm(song.bpm + 1);

$("vol").addEventListener("input", () => {
	if (master) master.gain.setTargetAtTime(volume(), ctx.currentTime, 0.02);
});

$("addBar").onclick = addBar;
$("addBar2").onclick = addBar;
$("clearSong").onclick = () => {
	if (!confirm("Clear the whole song and start over with one empty bar?")) return;
	if (play.on) stopPlayback();
	song = { bpm: song.bpm, bars: [emptyBar(16)] };
	save();
	render();
};

document.addEventListener("keydown", e => {
	if (e.code !== "Space") return;
	const el = document.activeElement;
	if (el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && el.type !== "range"))) return;
	e.preventDefault();
	if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
	togglePlayback();
});

// --- init ---
setBpm(song.bpm);
render();
