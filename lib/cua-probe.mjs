#!/usr/bin/env node
/**
 * CUA 抓屏探针 —— 供 wayland_doctor 调用，也可独立执行。
 *
 * 只做一件事：用 @trycua/cua-driver 的 getDesktopState 抓一张，报尺寸/字节数。
 * 成败都输出一行 JSON，不抛异常，让上层自己判断。
 *
 * 用法：
 *   ELECTRON_RUN_AS_NODE=1 dsh-desktop-next cua-probe.mjs <driver-dist-index.js>
 *
 * 注意：本文件的进程内会显式设 CUA_DRIVER_RS_ENABLE_WAYLAND=1。实测该变量
 * 在 native 库加载后再设置依然生效（每次 create 重读 environ），所以不需要
 * 依赖启动器注入。
 */

const DRIVER = process.argv[2] ||
  `${process.env.HOME}/.local/share/dsh-cua/node_modules/@trycua/cua-driver/dist/index.js`;

process.env.CUA_DRIVER_RS_ENABLE_WAYLAND ||= "1";

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

let driver;
try {
  const M = await import(DRIVER);
  driver = M.CuaDriver.create(undefined);
  const input = M.GetDesktopStateInput.new({ session: "doctor-probe" });
  const r = await driver.getDesktopState(input);

  if (r.isError) {
    out({ ok: false, error: String(r.text || "capture failed").trim().slice(0, 300) });
  } else {
    const im = (r.images || [])[0];
    const b64 = im?.dataBase64 ?? "";
    const bytes = b64 ? Buffer.from(b64, "base64").length : 0;
    let meta = {};
    try { meta = JSON.parse(r.structuredJson || "{}"); } catch {}
    out({
      ok: bytes > 0,
      bytes,
      mime: im?.mimeType || meta.screenshot_mime_type,
      width: meta.screenshot_width,
      height: meta.screenshot_height,
      text: String(r.text || "").trim(),
      ...(bytes ? {} : { error: "返回里没有 image 字节" }),
    });
  }
} catch (e) {
  out({ ok: false, error: String(e && e.message || e).slice(0, 300) });
} finally {
  try { await driver?.shutdown(); } catch {}
  try { driver?.uniffiDestroy?.(); } catch {}
}
