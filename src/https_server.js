import https from "node:https";
import os from "node:os";
import selfsigned from "selfsigned";
import { createApp } from "./server.js";

function getLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const item of list || []) {
      if (item.family === "IPv4" && !item.internal) {
        ips.push(item.address);
      }
    }
  }
  return ips;
}

const port = Number(process.env.HTTPS_PORT || 3443);
const lanIps = getLanIps();
const altNames = [
  { type: 2, value: "localhost" },
  { type: 7, ip: "127.0.0.1" },
  ...lanIps.map((ip) => ({ type: 7, ip })),
];

const pems = await selfsigned.generate([{ name: "commonName", value: "presensio-edlink.local" }], {
  days: 30,
  keySize: 2048,
  extensions: [{ name: "subjectAltName", altNames }],
});

const { server: httpApp, db } = createApp();
const requestListener = httpApp.listeners("request")[0];

const httpsServer = https.createServer({ key: pems.private, cert: pems.cert }, requestListener);
httpsServer.on("close", () => {
  try {
    db.close();
  } catch {
    // ignore
  }
});

httpsServer.listen(port, "0.0.0.0", () => {
  console.log(`Presensio EdLink HTTPS (Kamera Chrome/Safari Mobile) aktif:`);
  console.log(`  Local  : https://127.0.0.1:${port}`);
  for (const ip of lanIps) {
    console.log(`  HP LAN : https://${ip}:${port}  (Admin: https://${ip}:${port}/admin)`);
  }
});
