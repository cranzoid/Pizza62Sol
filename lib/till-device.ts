/**
 * Which devices are the store's till.
 *
 * A PIN is four digits, so it is only worth anything on a screen the owner has
 * chosen. Somebody with `manage_employees` signs in on the tablet once and turns
 * PIN sign-in on there; that leaves an HttpOnly cookie on the tablet and a hash
 * of it here. Everywhere else the admin still asks for an email and password,
 * which is also why switching this on cannot lock anybody out.
 */
import { getD1, getSetting } from "@/db/runtime";
import { parseCookie } from "@/lib/auth";
import { generateOpaqueToken, hashOpaqueToken } from "@/lib/domain";

const DEVICE_COOKIE = "p62_till_device";
const SETTING_KEY = "tillDevices";
const MAX_DEVICES = 10;
/** The longest a browser will keep a cookie. */
const DEVICE_COOKIE_SECONDS = 400 * 24 * 60 * 60;

type TillDevice = { id: string; name: string; tokenHash: string; pairedAt: number };

async function load(): Promise<TillDevice[]> {
  const value = await getSetting<{ devices?: TillDevice[] }>(SETTING_KEY).catch(() => ({ devices: [] }));
  return Array.isArray(value.devices) ? value.devices : [];
}

async function save(devices: TillDevice[], actorId: string): Promise<void> {
  await getD1()
    .prepare(
      `INSERT INTO settings (key, value_json, version, updated_by, updated_at) VALUES (?, ?, 1, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, version = settings.version + 1,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .bind(SETTING_KEY, JSON.stringify({ devices }), actorId, Date.now())
    .run();
}

export async function isTillDevice(request: Request): Promise<boolean> {
  const token = parseCookie(request, DEVICE_COOKIE);
  if (!token) return false;
  const tokenHash = await hashOpaqueToken(token);
  return (await load()).some((device) => device.tokenHash === tokenHash);
}

export async function listTillDevices(): Promise<Array<{ id: string; name: string; pairedAt: number }>> {
  return (await load()).map(({ id, name, pairedAt }) => ({ id, name, pairedAt }));
}

export async function pairTillDevice(name: string, actorId: string): Promise<{ id: string; cookie: string }> {
  const token = generateOpaqueToken();
  const device = {
    id: crypto.randomUUID(),
    name: name.trim().slice(0, 60) || "Store till",
    tokenHash: await hashOpaqueToken(token),
    pairedAt: Date.now(),
  };
  await save([...(await load()), device].slice(-MAX_DEVICES), actorId);
  return {
    id: device.id,
    cookie: `${DEVICE_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${DEVICE_COOKIE_SECONDS}`,
  };
}

export async function removeTillDevice(id: string, actorId: string): Promise<void> {
  await save((await load()).filter((device) => device.id !== id), actorId);
}
