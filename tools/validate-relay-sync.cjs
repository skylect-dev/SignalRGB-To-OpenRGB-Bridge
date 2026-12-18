const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoDir = path.join(__dirname, "..");
const bridgeSource = fs.readFileSync(path.join(repoDir, "OpenRGBBridge.js"), "utf8");
const relaySource = fs.readFileSync(path.join(repoDir, "OpenRGBRelay.js"), "utf8");

function stripModules(code) {
	return code
		.replace(/^import\s+.*?;\s*$/gm, "")
		.replace(/^export\s+/gm, "");
}

function u16(v) {
	v >>>= 0;
	return [v & 0xFF, (v >>> 8) & 0xFF];
}

function u32(v) {
	v >>>= 0;
	return [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF];
}

function str(s) {
	const buf = Buffer.from(String(s) + "\0", "ascii");
	return u16(buf.length).concat(Array.from(buf));
}

function pkt(cmd, payload, devId = 0) {
	return Buffer.from(
		[0x4F, 0x52, 0x47, 0x42].concat(u32(devId), u32(cmd), u32(payload.length), payload)
	);
}

function buildMockMode(name, protoVer, numColors) {
	let m = [];
	m = m.concat(str(name));
	m = m.concat(u32(0), u32(0x1F), u32(0), u32(10)); // value, flags, speedMin, speedMax
	if (protoVer >= 3) {
		m = m.concat(u32(0), u32(100)); // brightnessMin, brightnessMax
	}
	m = m.concat(u32(1), u32(5), u32(3)); // colorMin, colorMax, speed
	if (protoVer >= 3) {
		m = m.concat(u32(80)); // brightness
	}
	m = m.concat(u32(0), u32(2)); // direction, colorMode
	m = m.concat(u16(numColors));
	for (let c = 0; c < numColors; c++) {
		m = m.concat(u32(0x00FF00));
	}
	return m;
}

function buildController0(protoVer, segCounts) {
	let body = [];
	body = body.concat(u32(0)); // type: motherboard
	body = body.concat(str("Test Motherboard"));
	if (protoVer >= 1) {
		body = body.concat(str("TestVendor"));
	}
	body = body.concat(str("Desc"), str("1.0"), str("SER001"), str("LOC0"));

	// 3 modes with varying color counts to catch parseMode offset bugs
	body = body.concat(u16(3), u32(0));
	body = body.concat(buildMockMode("Direct", protoVer, 0));
	body = body.concat(buildMockMode("Static", protoVer, 2));
	body = body.concat(buildMockMode("Rainbow", protoVer, 5));

	// 3 zones: Header 1 (35), Header 2 (28 with segments), Header 3 (1)
	body = body.concat(u16(3));
	body = body.concat(str("Header 1"), u32(1), u32(0), u32(100), u32(35), u16(0));
	if (protoVer >= 4) body = body.concat(u16(0));
	if (protoVer >= 5) body = body.concat(u32(0));

	const totalSegLeds = segCounts.reduce((a, b) => a + b.count, 0);
	body = body.concat(str("Header 2"), u32(1), u32(0), u32(100), u32(totalSegLeds), u16(0));
	if (protoVer >= 4) {
		body = body.concat(u16(segCounts.length));
		let start = 0;
		for (const seg of segCounts) {
			body = body.concat(str(seg.name), u32(1), u32(start), u32(seg.count));
			start += seg.count;
		}
	}
	if (protoVer >= 5) body = body.concat(u32(0));

	body = body.concat(str("Header 3"), u32(0), u32(1), u32(1), u32(1), u16(0));
	if (protoVer >= 4) body = body.concat(u16(0));
	if (protoVer >= 5) body = body.concat(u32(0));

	const ledCount = 35 + totalSegLeds + 1;
	body = body.concat(u16(ledCount));
	for (let i = 0; i < ledCount; i++) {
		body = body.concat(str("LED " + i), u32(i));
	}
	body = body.concat(u16(0)); // colors
	if (protoVer >= 5) body = body.concat(u16(0), u32(0)); // altNames, flags
	return u32(body.length + 4).concat(body);
}

function buildController1Matrix(protoVer) {
	let body = [];
	body = body.concat(u32(5)); // type: keyboard
	body = body.concat(str("Test Keyboard"));
	if (protoVer >= 1) body = body.concat(str("TestVendor"));
	body = body.concat(str("Desc"), str("1.0"), str("SER002"), str("LOC1"));
	body = body.concat(u16(1), u32(0));
	body = body.concat(buildMockMode("Direct", protoVer, 1));

	// 1 matrix zone (2x2 with 3 populated keys and 1 null cell)
	body = body.concat(u16(1));
	body = body.concat(str("Keys"), u32(2), u32(3), u32(3), u32(3));
	const matrixLen = 2 + 4 + 4 + 4 * 4;
	body = body.concat(u16(matrixLen), u32(2), u32(2));
	body = body.concat(u32(0), u32(1), u32(0xFFFFFFFF), u32(2));
	if (protoVer >= 4) body = body.concat(u16(0));
	if (protoVer >= 5) body = body.concat(u32(0));

	body = body.concat(u16(3));
	body = body.concat(str("K0"), u32(0), str("K1"), u32(1), str("K2"), u32(2));
	body = body.concat(u16(0));
	if (protoVer >= 5) body = body.concat(u16(0), u32(0));
	return u32(body.length + 4).concat(body);
}

let activeSegs = [
	{ name: "Segment", count: 2 },
	{ name: "Segment", count: 6 }, // duplicate name tests seenSubIds deduplication
	{ name: "Center", count: 12 },
	{ name: "Right", count: 6 },
	{ name: "Edge", count: 2 }
];

const udpListeners = {};
function makeUdpModule() {
	return {
		createSocket() {
			const handlers = {};
			return {
				on(ev, fn) { handlers[ev] = fn; },
				bind(port) {
					udpListeners[port] = (msg) => {
						if (handlers.message) {
							handlers.message({ data: JSON.stringify(msg), address: "127.0.0.1", port: 0 });
						}
					};
				},
				write(msg, host, port) {
					if (udpListeners[port]) {
						udpListeners[port](msg);
					}
				}
			};
		}
	};
}

let tcpHandlers = null;
const tcpModule = {
	createSocket() {
		const handlers = {};
		tcpHandlers = handlers;
		return {
			on(ev, fn) { handlers[ev] = fn; },
			connect() { if (handlers.connection) handlers.connection(); },
			close() {},
			send(bytes) {
				const buf = Buffer.from(bytes);
				const devId = buf.readUInt32LE(4);
				const cmd = buf.readUInt32LE(8);
				if (cmd === 40 && handlers.message) {
					handlers.message(pkt(40, u32(6), 0)); // OpenRGB server v6 -> capped to v5
				} else if (cmd === 0 && handlers.message) {
					handlers.message(pkt(0, u32(2), 0)); // 2 controllers
				} else if (cmd === 1 && handlers.message) {
					const ver = buf.length >= 20 ? buf.readUInt32LE(16) : 0;
					const payload = devId === 0 ? buildController0(ver, activeSegs) : buildController1Matrix(ver);
					const full = pkt(1, payload, devId);
					// Fragment TCP response into 2 chunks to verify rxBuffer reassembly
					handlers.message(full.subarray(0, 17));
					handlers.message(full.subarray(17));
				}
			}
		};
	}
};

// 1. Start OpenRGBRelay.js
const relayCtx = {
	tcp: tcpModule,
	udp: makeUdpModule(),
	service: { log() {} },
	console, Date, Math, Number, String, Array, Object, JSON, Boolean, isNaN, parseInt, Uint8Array, ArrayBuffer
};
vm.runInNewContext(stripModules(relaySource), relayCtx, { filename: "OpenRGBRelay.js" });
const relay = new relayCtx.DiscoveryService();
relay.Initialize();

assert.equal(relay.protocolVersion, 5, "server v6 should negotiate down to client v5");
assert.equal(relay.zoneCache[0].length, 3, "controller #0 should parse 3 zones despite 3 modes with colors");
assert.equal(relay.zoneCache[0][1].segments.length, 5, "zone #2 should parse 5 segments");
assert.equal(relay.zoneCache[1].length, 1, "controller #1 matrix keyboard should parse 1 zone");
assert.equal(relay.zoneCache[1][0].matrix.width, 2, "matrix width should be preserved");

// 2. Start OpenRGBBridge.js device context with stale cached zones (0 segments)
const subdevices = {};
const removed = [];
const bridgeCtx = {
	udp: makeUdpModule(),
	service: { log() {}, getSetting() { return ""; }, saveSetting() {} },
	device: {
		log() {},
		setName() {}, setImageFromUrl() {}, SetIsSubdeviceController() {},
		setSize() {}, setControllableLeds() {},
		createSubdevice(id) { subdevices[id] = { id }; },
		removeSubdevice(id) { removed.push(id); delete subdevices[id]; },
		setSubdeviceName(id, name) { subdevices[id].name = name; },
		setSubdeviceSize(id, w, h) { subdevices[id].size = [w, h]; },
		setSubdeviceLeds(id, names, positions) { subdevices[id].names = names; subdevices[id].positions = positions; },
		subdeviceColor() { return [0, 0, 0]; },
		pause() {}
	},
	controller: {
		id: "openrgb-mb",
		name: "Test Motherboard",
		openrgbIndex: 0,
		leds: Array.from({ length: 64 }, (_, i) => ({ name: "LED " + i, value: i })),
		zones: [
			{ id: 0, name: "Header 1", type: 1, ledsCount: 35, segments: [] },
			{ id: 1, name: "Header 2", type: 1, ledsCount: 28, segments: [] },
			{ id: 2, name: "Header 3", type: 0, ledsCount: 1, segments: [] }
		]
	},
	shutdownColor: "#009bde",
	LightingMode: "Canvas",
	forcedColor: "#009bde",
	console, Date, Math, Number, String, Array, Object, JSON, Boolean, RegExp, Error, isNaN, parseInt, Uint8Array, ArrayBuffer, setTimeout, clearTimeout
};
vm.runInNewContext(stripModules(bridgeSource), bridgeCtx, { filename: "OpenRGBBridge.js" });
bridgeCtx.Initialize();

assert.equal(removed.length, 3, "should remove 3 initial unsegmented subdevices");
const initialActive = Object.values(subdevices);
assert.equal(initialActive.length, 7, "should create 7 unique subdevices (1 + 5 segments including duplicate name + 1)");

// Verify exact offsets
const center = initialActive.find((s) => s.name === "Header 2 - Center");
assert.ok(center, "center segment must exist");
assert.equal(center.names.length, 12);
assert.equal(center.names[0], "LED 43");
assert.equal(center.names[11], "LED 54");

// 3. Verify empty-zone guard ignores empty z: [] packet
const beforeCount = Object.keys(subdevices).length;
relay.sendZonesToEndpoint(0, []);
assert.equal(Object.keys(subdevices).length, beforeCount, "empty zone response must not wipe populated layout");

// 4. Verify live CMD_DEVICE_LIST_UPDATED (100) refreshes segments without restart
activeSegs = [
	{ name: "Top", count: 14 },
	{ name: "Bottom", count: 14 }
];
tcpHandlers.message(pkt(100, [], 0));
const updatedActive = Object.values(subdevices);
assert.equal(updatedActive.length, 4, "live update should rebuild to 4 subdevices (1 + 2 segments + 1)");
const top = updatedActive.find((s) => s.name === "Header 2 - Top");
assert.equal(top.names[0], "LED 35");
assert.equal(top.names[13], "LED 48");

// 5. Verify no hardcoded device names or removed manual split UI leaked back in
assert.doesNotMatch(bridgeSource, /splitTargetZone|splitCounts|zoneSplits|D_LED1|D_LED2/);
assert.doesNotMatch(relaySource, /splitTargetZone|splitCounts|zoneSplits|D_LED1|D_LED2/);

console.log("OpenRGB relay sync validation passed.");
