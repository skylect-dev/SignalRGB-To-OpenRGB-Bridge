// OpenRGB Bridge Relay (Version 0.7.0)
// ---------------------------------------------------------------------------
// Companion service plugin for the OpenRGB Bridge addon on SignalRGB 2.5.86+.
// Problem: "@SignalRGB/tcp" is unavailable in the device script context.
// Solution:
//   - Device scripts send color frames ({ t: "f", i, c }) and zone-metadata
//     queries ({ t: "q", i, rp }) over UDP to 127.0.0.1:46748.
//   - This service plugin handles the TCP connection to OpenRGB SDK server
//     (127.0.0.1:6742), negotiates protocol v4+ (up to v5), forwards LED
//     frames, and fetches live controller zone/segment metadata on connect,
//     on device-list updates, or when requested over UDP.
//   - Parsed zones (including OpenRGB Zone Editor segments) are sent back to
//     the requesting device script over UDP ({ t: "z", i, p, z }).
// ---------------------------------------------------------------------------
import tcp from "@SignalRGB/tcp";
import udp from "@SignalRGB/udp";

export function Name() { return "OpenRGB Bridge Relay"; }
export function Version() { return "0.7.0"; }
export function Type() { return "network"; }
export function Publisher() { return "OpenRGB Bridge (Patch)"; }
export function Size() { return [1, 1]; }
export function DefaultPosition() { return [0, 70]; }
export function DefaultScale() { return 1.0; }
export function ControllableParameters() { return []; }

// Service-only plugin; device lifecycle hooks are unused.
export function Initialize() {}
export function Render() {}
export function Shutdown() {}

const RELAY_HOST = "127.0.0.1";
const RELAY_PORT = 46748;
const OPENRGB_HOST = "127.0.0.1";
const OPENRGB_PORT = 6742;
const CLIENT_PROTOCOL_VERSION = 5;

const CMD_REQUEST_CONTROLLER_COUNT = 0;
const CMD_REQUEST_CONTROLLER_DATA = 1;
const CMD_REQUEST_PROTOCOL_VERSION = 40;
const CMD_SET_CLIENT_NAME = 50;
const CMD_DEVICE_LIST_UPDATED = 100;
const CMD_UPDATE_LEDS = 1050;
const CMD_SET_CUSTOM_MODE = 1100;

const MIN_METADATA_REFRESH_MS = 2000;
const MAX_UDP_JSON_BYTES = 48000;

function rlog(message) {
	try {
		service.log("[Relay] " + message);
	} catch (e) {
	}
}

const ONCE = {};
function rlogOnce(key, message) {
	if (ONCE[key]) {
		return;
	}
	ONCE[key] = true;
	rlog(message);
}

function u16(value) {
	value = value >>> 0;
	return [value & 0xFF, (value >>> 8) & 0xFF];
}

function u32(value) {
	value = value >>> 0;
	return [value & 0xFF, (value >>> 8) & 0xFF, (value >>> 16) & 0xFF, (value >>> 24) & 0xFF];
}

function readU16(bytes, offset) {
	return (bytes[offset] || 0) | ((bytes[offset + 1] || 0) << 8);
}

function readU32(bytes, offset) {
	return ((bytes[offset] || 0)
		| ((bytes[offset + 1] || 0) << 8)
		| ((bytes[offset + 2] || 0) << 16)
		| ((bytes[offset + 3] || 0) << 24)) >>> 0;
}

function clampByte(value) {
	const parsed = Number(value);
	if (isNaN(parsed) || parsed < 0) {
		return 0;
	}
	return parsed > 255 ? 255 : Math.floor(parsed);
}

function normalizeBytes(value) {
	if (!value) {
		return [];
	}
	if (Array.isArray(value)) {
		return value.map(clampByte);
	}
	if (typeof ArrayBuffer !== "undefined" && value instanceof ArrayBuffer) {
		return Array.from(new Uint8Array(value));
	}
	if (typeof ArrayBuffer !== "undefined" && value.buffer instanceof ArrayBuffer) {
		const offset = value.byteOffset || 0;
		const length = value.byteLength !== undefined ? value.byteLength : value.length;
		return Array.from(new Uint8Array(value.buffer, offset, length));
	}
	if (typeof value === "string") {
		const bytes = [];
		for (let i = 0; i < value.length; i++) {
			bytes.push(value.charCodeAt(i) & 0xFF);
		}
		return bytes;
	}
	if (typeof value.length === "number") {
		const bytes = [];
		for (let i = 0; i < value.length; i++) {
			bytes.push(clampByte(value[i]));
		}
		return bytes;
	}
	return [];
}

function hasMagic(bytes, offset) {
	return bytes[offset] === 0x4F
		&& bytes[offset + 1] === 0x52
		&& bytes[offset + 2] === 0x47
		&& bytes[offset + 3] === 0x42;
}

function stringBytes(text) {
	const bytes = [];
	text = String(text || "");
	for (let i = 0; i < text.length; i++) {
		bytes.push(text.charCodeAt(i) & 0x7F);
	}
	bytes.push(0);
	return bytes;
}

function bytesToString(bytes) {
	let text = "";
	for (let i = 0; i < bytes.length; i++) {
		text += String.fromCharCode(bytes[i]);
	}
	return text;
}

function ByteReader(bytes) {
	this.bytes = normalizeBytes(bytes);
	this.offset = 0;
}

ByteReader.prototype.remaining = function () {
	return this.bytes.length - this.offset;
};

ByteReader.prototype.u16 = function () {
	const value = readU16(this.bytes, this.offset);
	this.offset += 2;
	return value;
};

ByteReader.prototype.u32 = function () {
	const value = readU32(this.bytes, this.offset);
	this.offset += 4;
	return value;
};

ByteReader.prototype.i32 = function () {
	const value = this.u32();
	return value > 0x7FFFFFFF ? value - 0x100000000 : value;
};

ByteReader.prototype.string = function () {
	const length = this.u16();
	if (length <= 0) {
		return "";
	}
	const bytes = this.bytes.slice(this.offset, this.offset + length);
	this.offset += length;
	if (bytes.length > 0 && bytes[bytes.length - 1] === 0) {
		bytes.pop();
	}
	return bytesToString(bytes);
};

ByteReader.prototype.skip = function (count) {
	this.offset += Math.max(0, count);
};

function parseMode(reader, protocolVersion) {
	reader.string(); // name
	reader.skip(4 * 4); // value, flags, speedMin, speedMax
	if (protocolVersion >= 3) {
		reader.skip(4 * 2); // brightnessMin, brightnessMax
	}
	reader.skip(4 * 3); // colorMin, colorMax, speed
	if (protocolVersion >= 3) {
		reader.skip(4); // brightness
	}
	reader.skip(4 * 2); // direction, colorMode
	const colorCount = reader.u16();
	reader.skip(colorCount * 4);
}

function parseZone(reader, index, protocolVersion) {
	const zone = {
		id: index,
		name: reader.string(),
		type: reader.i32(),
		ledsMin: reader.u32(),
		ledsMax: reader.u32(),
		ledsCount: reader.u32(),
		matrix: undefined,
		segments: [],
		flags: 0
	};

	const matrixLength = reader.u16();
	if (matrixLength > 0) {
		const height = reader.u32();
		const width = reader.u32();
		const keys = [];
		for (let row = 0; row < height; row++) {
			keys[row] = [];
			for (let col = 0; col < width; col++) {
				const value = reader.u32();
				keys[row][col] = value === 0xFFFFFFFF ? null : value;
			}
		}
		zone.matrix = { size: matrixLength, height: height, width: width, keys: keys };
	}

	if (protocolVersion >= 4 && reader.remaining() >= 2) {
		const segmentCount = reader.u16();
		for (let i = 0; i < segmentCount; i++) {
			zone.segments.push({
				name: reader.string(),
				type: reader.i32(),
				startIndex: reader.u32(),
				ledsCount: reader.u32()
			});
		}
	}

	if (protocolVersion >= 5 && reader.remaining() >= 4) {
		zone.flags = reader.u32();
	}

	return zone;
}

function parseControllerZones(payload, deviceIndex, protocolVersion) {
	const reader = new ByteReader(payload);
	reader.u32(); // data_size
	reader.i32(); // type
	const name = reader.string();
	if (protocolVersion >= 1) {
		reader.string(); // vendor
	}
	reader.string(); // description
	reader.string(); // version
	reader.string(); // serial
	reader.string(); // location

	const modeCount = reader.u16();
	reader.i32(); // activeMode
	for (let i = 0; i < modeCount; i++) {
		parseMode(reader, protocolVersion);
	}

	const zoneCount = reader.u16();
	const zones = [];
	for (let i = 0; i < zoneCount; i++) {
		zones.push(parseZone(reader, i, protocolVersion));
	}

	return {
		openrgbIndex: deviceIndex,
		name: name,
		zones: zones
	};
}

function encodePacket(commandId, payload, deviceIndex) {
	return [0x4F, 0x52, 0x47, 0x42]
		.concat(u32(deviceIndex || 0))
		.concat(u32(commandId))
		.concat(u32(payload.length))
		.concat(payload);
}

function decodePacket(packetBytes) {
	return {
		deviceId: readU32(packetBytes, 4),
		commandId: readU32(packetBytes, 8),
		length: readU32(packetBytes, 12),
		payload: packetBytes.slice(16)
	};
}

function encodeUpdateLeds(colors) {
	let payload = u32(4 + 2 + 4 * colors.length).concat(u16(colors.length));
	for (let i = 0; i < colors.length; i++) {
		const c = Array.isArray(colors[i]) ? colors[i] : [0, 0, 0];
		payload = payload.concat(u32(clampByte(c[0]) | (clampByte(c[1]) << 8) | (clampByte(c[2]) << 16)));
	}
	return payload;
}

function summarizeZones(zones) {
	if (!zones || zones.length === 0) {
		return "0 zone(s)";
	}
	const parts = [];
	for (let i = 0; i < zones.length; i++) {
		const z = zones[i];
		const segCount = (z.segments && z.segments.length) ? z.segments.length : 0;
		parts.push((z.name || ("Zone " + (i + 1))) + ": " + (z.ledsCount || 0) + " LEDs" + (segCount > 0 ? " (" + segCount + " seg)" : ""));
	}
	return zones.length + " zone(s) [" + parts.join(", ") + "]";
}

function stripZoneMatrices(zones) {
	const output = [];
	for (let i = 0; i < (zones || []).length; i++) {
		const z = zones[i];
		output.push({
			id: z.id,
			name: z.name,
			type: z.type,
			ledsMin: z.ledsMin,
			ledsMax: z.ledsMax,
			ledsCount: z.ledsCount,
			segments: z.segments || [],
			flags: z.flags || 0
		});
	}
	return output;
}

export function DiscoveryService() {
	this.IconUrl = "https://raw.githubusercontent.com/Fefedu973/SignalRGB-To-OpenRGB-Bridge/main/signalbridge.png";
	this.udpSocket = null;
	this.tcpSocket = null;
	this.connected = false;
	this.connecting = false;
	this.connectStartedAt = 0;
	this.nextConnectAt = 0;
	this.modeSet = {};
	this.framesForwarded = 0;
	this.rxBuffer = [];
	this.protocolVersion = 0;
	this.protocolNegotiated = false;
	this.zoneCache = {};
	this.deviceEndpoints = {};
	this.lastMetadataRequestAt = {};

	this.Initialize = function () {
		rlog("Relay service starting (v" + Version() + "). tcp=" + typeof tcp + ", udp=" + typeof udp + ".");
		this.startUdp();
		this.connectTcp();
	};

	this.Update = function () {
		if (!this.connected && !this.connecting && Date.now() >= this.nextConnectAt) {
			this.connectTcp();
		}
		if (this.connecting && Date.now() - this.connectStartedAt > 5000) {
			rlog("Connection to OpenRGB timed out, retrying later.");
			this.dropTcp();
		}
	};

	this.startUdp = function () {
		if (this.udpSocket) {
			return;
		}
		try {
			this.udpSocket = udp.createSocket();
			this.udpSocket.on("message", this.onUdpMessage.bind(this));
			this.udpSocket.on("error", function (err, msg) {
				rlog("UDP error: " + String(msg || err));
			});
			this.udpSocket.bind(RELAY_PORT);
			rlog("Listening on UDP port " + RELAY_PORT + ".");
		} catch (e) {
			rlog("Failed to open UDP port " + RELAY_PORT + ": " + String(e));
			this.udpSocket = null;
		}
	};

	this.connectTcp = function () {
		if (this.connected || this.connecting) {
			return;
		}
		this.connecting = true;
		this.connectStartedAt = Date.now();
		const self = this;
		try {
			const socket = tcp.createSocket();
			const onUp = function () {
				if (self.connected) {
					return;
				}
				self.connected = true;
				self.connecting = false;
				self.modeSet = {};
				self.rxBuffer = [];
				self.protocolVersion = 0;
				self.protocolNegotiated = false;
				self.lastMetadataRequestAt = {};
				rlog("Connected to OpenRGB (" + OPENRGB_HOST + ":" + OPENRGB_PORT + ").");
				self.send(CMD_SET_CLIENT_NAME, stringBytes("SignalRGB OpenRGB Bridge (Relay)"), 0);
				self.send(CMD_REQUEST_PROTOCOL_VERSION, u32(CLIENT_PROTOCOL_VERSION), 0);
			};
			const onDown = function () {
				if (self.connected || self.connecting) {
					rlog("Disconnected from OpenRGB.");
				}
				self.dropTcp();
			};
			const bindings = [
				["connection", onUp],
				["close", onDown],
				["error", function (err, msg) {
					rlog("TCP error: " + String(msg || err));
					onDown();
				}],
				["message", function (value) {
					const payload = value && value.data !== undefined ? value.data : value;
					self.onTcpData(payload);
				}]
			];
			for (let i = 0; i < bindings.length; i++) {
				try {
					socket.on(bindings[i][0], bindings[i][1]);
				} catch (e) {
				}
			}
			this.tcpSocket = socket;
			socket.connect(OPENRGB_HOST, OPENRGB_PORT);
		} catch (e) {
			rlog("Failed to initiate TCP connection: " + String(e));
			this.dropTcp();
		}
	};

	this.dropTcp = function () {
		const socket = this.tcpSocket;
		this.tcpSocket = null;
		this.connected = false;
		this.connecting = false;
		this.modeSet = {};
		this.rxBuffer = [];
		this.protocolNegotiated = false;
		this.zoneCache = {};
		this.lastMetadataRequestAt = {};
		this.nextConnectAt = Date.now() + 3000;
		if (socket) {
			try {
				socket.close();
			} catch (e) {
			}
		}
	};

	this.send = function (commandId, payload, deviceIndex) {
		if (!this.connected || !this.tcpSocket) {
			return false;
		}
		try {
			this.tcpSocket.send(encodePacket(commandId, payload, deviceIndex));
			return true;
		} catch (e) {
			rlog("Send to OpenRGB failed: " + String(e));
			this.dropTcp();
			return false;
		}
	};

	this.requestControllerData = function (deviceIndex, force) {
		if (!this.connected || !this.protocolNegotiated) {
			return false;
		}
		const index = Number(deviceIndex) || 0;
		const now = Date.now();
		const lastAt = this.lastMetadataRequestAt[index] || 0;
		if (!force && now - lastAt < MIN_METADATA_REFRESH_MS) {
			return false;
		}
		this.lastMetadataRequestAt[index] = now;
		const payload = this.protocolVersion > 0 ? u32(this.protocolVersion) : [];
		return this.send(CMD_REQUEST_CONTROLLER_DATA, payload, index);
	};

	this.requestAllControllersMetadata = function () {
		if (!this.connected || !this.protocolNegotiated) {
			return;
		}
		this.send(CMD_REQUEST_CONTROLLER_COUNT, [], 0);
	};

	this.sendZonesToEndpoint = function (deviceIndex, zones) {
		if (!this.udpSocket) {
			return;
		}
		const endpoint = this.deviceEndpoints[deviceIndex];
		if (!endpoint || !endpoint.port) {
			return;
		}
		let payload = {
			t: "z",
			i: Number(deviceIndex),
			p: this.protocolVersion,
			z: zones
		};
		try {
			if (JSON.stringify(payload).length > MAX_UDP_JSON_BYTES) {
				payload = {
					t: "z",
					i: Number(deviceIndex),
					p: this.protocolVersion,
					z: stripZoneMatrices(zones)
				};
			}
			this.udpSocket.write(payload, endpoint.host || RELAY_HOST, endpoint.port);
			rlogOnce("sent-z-" + deviceIndex + "-" + endpoint.port, "Sent " + payload.z.length + " zone(s) to bridge at " + (endpoint.host || RELAY_HOST) + ":" + endpoint.port + ".");
		} catch (e) {
			rlog("Failed to send zone metadata to device #" + deviceIndex + ": " + String(e));
		}
	};

	this.onTcpData = function (chunk) {
		const bytes = normalizeBytes(chunk);
		if (bytes.length === 0) {
			return;
		}
		for (let i = 0; i < bytes.length; i++) {
			this.rxBuffer.push(bytes[i]);
		}
		if (this.rxBuffer.length > 4 * 1024 * 1024) {
			rlog("TCP receive buffer exceeded 4 MB; resetting buffer.");
			this.rxBuffer = [];
			return;
		}

		while (this.rxBuffer.length >= 16) {
			if (!hasMagic(this.rxBuffer, 0)) {
				let magicOffset = -1;
				for (let i = 1; i <= this.rxBuffer.length - 4; i++) {
					if (hasMagic(this.rxBuffer, i)) {
						magicOffset = i;
						break;
					}
				}
				if (magicOffset < 0) {
					this.rxBuffer = this.rxBuffer.slice(Math.max(0, this.rxBuffer.length - 3));
					return;
				}
				this.rxBuffer = this.rxBuffer.slice(magicOffset);
				if (this.rxBuffer.length < 16) {
					return;
				}
			}

			const payloadLength = readU32(this.rxBuffer, 12);
			const packetLength = 16 + payloadLength;
			if (this.rxBuffer.length < packetLength) {
				return;
			}

			const packetBytes = this.rxBuffer.slice(0, packetLength);
			this.rxBuffer = this.rxBuffer.slice(packetLength);
			this.dispatchPacket(decodePacket(packetBytes));
		}
	};

	this.dispatchPacket = function (packet) {
		if (packet.commandId === CMD_REQUEST_PROTOCOL_VERSION) {
			const serverVersion = packet.payload.length >= 4 ? readU32(packet.payload, 0) : 0;
			this.protocolVersion = Math.min(serverVersion, CLIENT_PROTOCOL_VERSION);
			this.protocolNegotiated = true;
			rlog("Negotiated OpenRGB protocol v" + this.protocolVersion + " (server v" + serverVersion + ").");
			this.requestAllControllersMetadata();
			return;
		}

		if (packet.commandId === CMD_DEVICE_LIST_UPDATED) {
			rlog("OpenRGB device list updated; refreshing zone metadata.");
			this.zoneCache = {};
			this.lastMetadataRequestAt = {};
			this.requestAllControllersMetadata();
			return;
		}

		if (packet.commandId === CMD_REQUEST_CONTROLLER_COUNT) {
			if (packet.payload.length < 4) {
				return;
			}
			const count = readU32(packet.payload, 0);
			rlog("OpenRGB reported " + count + " controller(s); fetching zones/segments.");
			for (let i = 0; i < count; i++) {
				this.requestControllerData(i, true);
			}
			return;
		}

		if (packet.commandId === CMD_REQUEST_CONTROLLER_DATA) {
			try {
				const parsed = parseControllerZones(packet.payload, packet.deviceId, this.protocolVersion);
				this.zoneCache[packet.deviceId] = parsed.zones;
				rlog("Controller #" + packet.deviceId + " (" + (parsed.name || "?") + "): " + summarizeZones(parsed.zones));
				this.sendZonesToEndpoint(packet.deviceId, parsed.zones);
			} catch (e) {
				rlog("Failed to parse controller #" + packet.deviceId + " data: " + String(e));
			}
		}
	};

	this.recordEndpoint = function (deviceIndex, message, rawValue) {
		let port = Number(message && message.rp);
		let host = RELAY_HOST;
		if ((!port || isNaN(port)) && rawValue && rawValue.port) {
			port = Number(rawValue.port);
			if (rawValue.address) {
				host = String(rawValue.address);
			}
		}
		if (port > 0 && port <= 65535) {
			this.deviceEndpoints[deviceIndex] = { host: host, port: Math.floor(port) };
		}
	};

	this.onUdpMessage = function (value) {
		let message = value ? (value.data !== undefined ? value.data : value) : null;
		if (typeof message === "string") {
			try {
				message = JSON.parse(message);
			} catch (e) {
				rlogOnce("parse", "Unreadable UDP message: " + String(message).substring(0, 80));
				return;
			}
		}
		if (!message || !message.t) {
			return;
		}

		const index = Number(message.i) || 0;
		this.recordEndpoint(index, message, value);

		if (message.t === "q") {
			// Metadata query from OpenRGBBridge.js
			rlogOnce("recv-q-" + index, "Received zone query from bridge for OpenRGB device #" + index + ".");
			if (this.zoneCache[index]) {
				this.sendZonesToEndpoint(index, this.zoneCache[index]);
			}
			this.requestControllerData(index, Boolean(message.f));
			return;
		}

		if (message.t !== "f" || !Array.isArray(message.c)) {
			return;
		}

		rlogOnce("first-" + index, "First frame received (OpenRGB device #" + index + ", " + message.c.length + " LEDs).");
		if (!this.connected) {
			return;
		}
		if (!this.modeSet[index]) {
			this.send(CMD_SET_CUSTOM_MODE, [], index);
			this.modeSet[index] = true;
			rlog("Set OpenRGB device #" + index + " to Direct mode.");
		}
		if (this.send(CMD_UPDATE_LEDS, encodeUpdateLeds(message.c), index)) {
			this.framesForwarded++;
			rlogOnce("forwarded-" + index, "First frame forwarded to OpenRGB device #" + index + ".");
		}
	};
}
