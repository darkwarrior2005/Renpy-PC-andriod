// Sends a file straight from one browser to another over WebRTC. A public PeerJS server only
// passes on the short messages the two browsers need to find each other. The file never goes there.

const SERVICE = "wss://0.peerjs.com/peerjs";
const ROUTES = { iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }] };
const PIECE = 64 * 1024; // the largest message every browser accepts
const BLOCK = 2 ** 20; // what the receiver asks for at a time
const LANES = 6; // connections per download, because a browser is slow over a single one
const PER_LANE = 2; // blocks asked for at once on each connection
const AHEAD = 32; // blocks that may be waiting for an earlier one

/** A random name that can't be guessed, since whoever knows it can get the file. */
function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, (c) => ({ "+": "A", "/": "B", "=": "" })[c]);
}

/** Exchanges messages with other browsers by name, and reconnects when the line drops. */
function openMailbox(id, { onOpen, onLost, onMessage }) {
  const token = randomId();
  let socket;
  let closed = false;
  let wait = 1000;
  const connect = () => {
    socket = new WebSocket(`${SERVICE}?key=peerjs&id=${id}&token=${token}&version=1.5.5`);
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === "OPEN") {
        wait = 1000;
        onOpen();
      } else onMessage(message);
    };
    socket.onclose = () => {
      if (closed) return;
      onLost?.();
      setTimeout(() => closed || connect(), wait);
      wait = Math.min(wait * 2, 30000);
    };
  };
  connect();
  const send = (message) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
  const heartbeat = setInterval(() => send({ type: "HEARTBEAT" }), 5000);
  return {
    send,
    close() {
      closed = true;
      clearInterval(heartbeat);
      socket.close();
    },
  };
}

/**
 * One connection to another browser. Returns a function for the messages that arrive from it.
 * The messages follow PeerJS's format, because the server drops clients that send anything else.
 */
function openPeer(mailbox, other, connectionId) {
  const peer = new RTCPeerConnection(ROUTES);
  let ready = Promise.resolve();
  const send = (type, content) => mailbox.send({ type, dst: other, payload: { ...content, type: "data", connectionId } });
  peer.onicecandidate = ({ candidate }) => candidate && send("CANDIDATE", { candidate: candidate.toJSON() });
  const describe = async (type, extra) => {
    await peer.setLocalDescription();
    send(type, { sdp: { type: peer.localDescription.type, sdp: peer.localDescription.sdp }, ...extra });
  };
  // One at a time, because a route can't be added before the description it belongs to.
  const receive = ({ type, payload }) => (ready = ready.then(async () => {
    if (type === "CANDIDATE") await peer.addIceCandidate(payload.candidate);
    else if (type === "OFFER" || type === "ANSWER") {
      await peer.setRemoteDescription(payload.sdp);
      if (type === "OFFER") await describe("ANSWER");
    }
  }).catch((error) => console.warn("Connection message ignored:", error)));
  const offer = () => describe("OFFER", { label: connectionId, serialization: "raw", reliable: true });
  return { peer, receive, offer };
}

/**
 * Offers a file to anyone who has the returned id, for as long as this page stays open.
 * onChange gets { online, active: [fraction, …], finished } whenever something changes.
 */
export function shareFile(blob, name, onChange) {
  const id = randomId();
  const lanes = new Map(); // connection id -> { other, peer, receive }
  const active = new Map(); // receiver -> bytes sent
  let online = false;
  let finished = 0;
  const changed = () => onChange({ online, active: [...active.values()].map((sent) => Math.min(1, sent / blob.size)), finished });

  function drop(key) {
    const lane = lanes.get(key);
    if (!lane) return;
    lanes.delete(key);
    lane.peer.close();
    if ([...lanes.values()].every(({ other }) => other !== lane.other) && active.delete(lane.other)) changed();
  }

  /** Answers requests, which are block numbers, or "done" when the receiver has everything. */
  function serve(channel, other, key) {
    let last = Promise.resolve();
    const answer = async (block) => {
      const bytes = await blob.slice(block * BLOCK, (block + 1) * BLOCK).arrayBuffer();
      for (let at = 0; at < bytes.byteLength; at += PIECE) {
        channel.send(new Uint8Array(bytes, at, Math.min(PIECE, bytes.byteLength - at)));
      }
      active.set(other, (active.get(other) ?? 0) + bytes.byteLength);
      changed();
    };
    channel.onmessage = ({ data }) => {
      if (data === "done") {
        active.delete(other);
        finished++;
        changed();
      } else {
        last = last.then(() => lanes.has(key) && answer(Number(data))).catch((error) => {
          console.warn("Connection dropped:", error);
          drop(key);
        });
      }
    };
    channel.onclose = () => drop(key);
    channel.send(JSON.stringify({ name, size: blob.size }));
  }

  const mailbox = openMailbox(id, {
    onOpen() {
      online = true;
      changed();
    },
    onLost() {
      online = false;
      changed();
    },
    onMessage(message) {
      const other = message.src;
      const key = message.payload?.connectionId;
      if (message.type === "OFFER" && !lanes.has(key)) {
        const lane = { other, ...openPeer(mailbox, other, key) };
        lanes.set(key, lane);
        lane.peer.ondatachannel = ({ channel }) => {
          const start = () => serve(channel, other, key);
          if (channel.readyState === "open") start();
          else channel.onopen = start;
        };
        lane.peer.onconnectionstatechange = () => lane.peer.connectionState === "failed" && drop(key);
      }
      lanes.get(key)?.receive(message);
    },
  });

  return {
    id,
    stop() {
      mailbox.close();
      for (const key of [...lanes.keys()]) drop(key);
    },
  };
}

export class ShareError extends Error {}

/**
 * Connects to a shared file. Resolves to { name, size, read(), close() }, where read() gives the
 * next pieces as an array of ArrayBuffers, or null at the end. It never gets far ahead of what is read.
 */
export function receiveFile(id) {
  return new Promise((resolve, reject) => {
    const lanes = new Map(); // connection id -> { peer, receive, channel, wanted }
    const retry = []; // blocks that a dropped connection still owed
    const ready = new Map(); // block -> its pieces
    let size = null;
    let started = false;
    let nextRequest = 0;
    let nextRead = 0;
    let failure = null;
    let wake = () => {};
    const count = () => Math.ceil(size / BLOCK);

    const close = () => {
      mailbox.close();
      for (const { peer } of lanes.values()) peer.close();
      lanes.clear();
    };
    const fail = (message) => {
      failure ??= new ShareError(message);
      clearTimeout(limit);
      close();
      reject(failure);
      wake();
    };

    function request() {
      if (!started) return;
      for (const { channel, wanted } of lanes.values()) {
        while (channel.readyState === "open" && wanted.length < PER_LANE) {
          const fresh = nextRequest < Math.min(count(), nextRead + AHEAD);
          if (!retry.length && !fresh) return;
          const block = retry.length ? retry.shift() : nextRequest++;
          wanted.push({ block, pieces: [], missing: Math.min(BLOCK, size - block * BLOCK) });
          channel.send(String(block));
        }
      }
    }

    function drop(key) {
      const lane = lanes.get(key);
      if (!lane) return;
      lanes.delete(key);
      lane.peer.close();
      retry.push(...lane.wanted.map(({ block }) => block));
      if (size !== null && nextRead < count() && ![...lanes.values()].some(({ channel }) => channel.readyState === "open")) {
        fail("The connection was lost before the download finished. Check that the other page is still open, then try again.");
      } else request();
    }

    function addLane() {
      const key = `dc_${randomId()}`;
      const lane = { ...openPeer(mailbox, id, key), wanted: [] };
      lanes.set(key, lane);
      const channel = (lane.channel = lane.peer.createDataChannel(key));
      channel.binaryType = "arraybuffer";
      channel.onclose = () => drop(key);
      lane.peer.onconnectionstatechange = () => lane.peer.connectionState === "failed" && size !== null && drop(key);
      channel.onmessage = ({ data }) => {
        if (typeof data === "string") {
          if (size === null) begin(JSON.parse(data));
          else request();
          return;
        }
        const current = lane.wanted[0];
        current.pieces.push(data);
        current.missing -= data.byteLength;
        if (current.missing > 0) return;
        lane.wanted.shift();
        ready.set(current.block, current.pieces);
        request();
        wake();
      };
      lane.offer();
    }

    function begin(file) {
      size = file.size;
      clearTimeout(limit);
      for (let i = 1; i < LANES; i++) addLane();
      resolve({
        name: file.name,
        size,
        async read() {
          started = true;
          request();
          while (!ready.has(nextRead) && !failure && nextRead < count()) await new Promise((next) => (wake = next));
          if (failure) throw failure;
          if (nextRead === count()) {
            [...lanes.values()].find(({ channel }) => channel.readyState === "open")?.channel.send("done");
            return null;
          }
          const pieces = ready.get(nextRead);
          ready.delete(nextRead++);
          request();
          return pieces;
        },
        close: () => setTimeout(close, 2000), // lets the last message arrive
      });
    }

    const mailbox = openMailbox(randomId(), {
      onOpen: () => size === null && !lanes.size && addLane(),
      onMessage(message) {
        if (message.src !== id) return;
        if (message.type === "EXPIRE") {
          if (size === null) fail("This link isn't active. The page that made it has to stay open. Ask for a new link.");
        } else lanes.get(message.payload?.connectionId)?.receive(message);
      },
    });
    const limit = setTimeout(() => fail("The two devices couldn't reach each other. Connect both to the same Wi-Fi and try again."), 30000);
  });
}
