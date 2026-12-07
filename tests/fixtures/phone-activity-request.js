'use strict';

const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');

// Exercise the Express stack and HTTP response without a local listener.
function request (app, url, headers = {}, method = 'GET', onResponse) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = new Duplex({
      read () {},
      write (chunk, encoding, done) {
        chunks.push(chunk);
        done();
      }
    });
    socket.remoteAddress = '127.0.0.1';
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = headers;
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 0;
    req.push(null);

    const res = new ServerResponse(req);
    res.assignSocket(socket);
    res.on('error', reject);
    res.on('finish', () => {
      socket.destroy();
      const response = Buffer.concat(chunks).toString('utf8');
      const body = response.slice(response.indexOf('\r\n\r\n') + 4);
      resolve({ status: res.statusCode, headers: res.getHeaders(), body });
    });
    if (onResponse) {
      res.on('close', () => resolve({ closed: true }));
      onResponse(res, socket);
    }
    app(req, res);
  });
}

module.exports = request;
