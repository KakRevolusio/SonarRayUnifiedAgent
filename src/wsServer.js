'use strict';

const crypto = require('crypto');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Minimal, zero-dependency RFC 6455 WebSocket server attachment for Node http/https servers.
 * Compatible with browser WebSocket clients connecting to ws://127.0.0.1:9002.
 */
function encodeFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function attachWebSocketServer(httpServer, { onMessage, logger }) {
  const clients = new Set();

  function sendText(socket, text) {
    if (socket.destroyed || !socket.writable) return;
    socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
  }

  function broadcastJson(obj) {
    const text = JSON.stringify(obj);
    for (const sock of clients) {
      sendText(sock, text);
    }
  }

  httpServer.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ];
    socket.write(headers.join('\r\n'));
    clients.add(socket);

    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(16 * 1024 * 1024)) {
            socket.destroy();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;

        let maskKey = null;
        if (masked) {
          maskKey = buffer.subarray(offset, offset + 4);
          offset += 4;
        }

        const rawPayload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
        buffer = buffer.subarray(offset + payloadLen);

        if (masked && maskKey) {
          for (let i = 0; i < rawPayload.length; i++) {
            rawPayload[i] ^= maskKey[i % 4];
          }
        }

        if (opcode === 0x8) {
          socket.end(encodeFrame(0x8, Buffer.alloc(0)));
          clients.delete(socket);
          return;
        }
        if (opcode === 0x9) {
          // Ping -> Pong
          socket.write(encodeFrame(0xA, rawPayload));
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2) {
          const text = rawPayload.toString('utf8');
          Promise.resolve(onMessage(text, (replyObj) => {
            sendText(socket, typeof replyObj === 'string' ? replyObj : JSON.stringify(replyObj));
          })).catch((err) => {
            if (logger) logger.error('WebSocket message handler error', { error: err.message });
          });
        }
      }
    });

    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));
  });

  return { clients, broadcastJson, sendText };
}

module.exports = { attachWebSocketServer, encodeFrame };
