<?php
/* Rolling Peak — publishing endpoint.
 *
 * The website keeps one official record of finished open plays in data/openplays.json and the
 * photos in data/photos/<sessionId>/. The browser app reads the JSON directly; only admins write,
 * through this file. The admin PIN is the credential: the app sends SHA-256(pin) in the
 * X-Admin-Key header, and a password_hash of that is kept in data/.admin (the first PIN claims it).
 *
 * GET  ?action=status                        -> { server:true, pin:bool }
 * POST ?action=claim        key              -> set the admin key if none exists yet
 * POST ?action=login        key              -> { ok, reason? }
 * POST ?action=publish      key, session     -> upsert one open play (JSON string); server keeps its own photo list
 * POST ?action=delete       key, id          -> remove an open play and its photos
 * POST ?action=upload       key, id, file    -> add a photo to an open play; returns the full photo list
 * POST ?action=deletePhoto  key, id, photo   -> remove one photo
 * GET  ?action=upcoming                      -> { events:[...] }  scheduled open plays (seeded from data/upcoming.seed.json)
 * POST ?action=saveUpcoming key, events      -> replace the scheduled list (JSON array)
 * POST ?action=rsvp        key, id          -> { ok, names:[...], guests:N } the confirmed players read off the RSVP
 *                                               page of that scheduled open play, for the roster paste box
 * GET  ?action=live[&v=N]                    -> { version, updatedAt, state } the live open play (roster, queue, courts, games);
 *                                               with v equal to the current version only { version, same:true } comes back
 * POST ?action=saveLive     key, base, state -> replace the live open play if base is still the current version; otherwise
 *                                               409 { conflict:true, version, state } so the device can catch up and redo
 * POST ?action=auditAdd     key, id, entries -> append audit entries (JSON array) to that open play's log, data/audit/<id>.jsonl
 * POST ?action=auditGet     key, id          -> { ok, entries:[...] } that open play's log from every admin device, oldest first
 * POST ?action=ciCode       code             -> { ok } is this tonight's check-in code, or the key in the printed QR?
 * POST ?action=ciSend       token, type, ... -> { ok, id } a player's phone asks for something: in (check in), new (not on the
 *                                               roster), bench, back, out, game (set one up with the three in 'with'; the organizer decides), nogame (take that
 *                                               back). It waits in data/.checkin until an admin device does it
 * POST ?action=ciLeave      token, player    -> { ok } this phone no longer follows that player
 * POST ?action=ciInbox      key, dev         -> { ok, sid, code, big, items, phones, lead } what the phones asked for, for an admin device
 * POST ?action=ciSet        key, op, value   -> op key (replace the printed QR), code (new code for tonight), big (none|auto|on|off: the QR on the TV), reset (free a
 *                                               player from the phone that checked them in); replies like ciInbox
 *
 * The live open play is one shared record (data/live.json) so any number of admin devices can run the same
 * session: every change is pushed here and every device polls for a newer version. The version number is the
 * guard: a write based on a stale version is refused instead of silently overwriting the other admin's change.
 */
declare(strict_types=1);
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

const DATA_DIR   = __DIR__ . '/data';
const PHOTO_DIR  = DATA_DIR . '/photos';
const DATA_FILE  = DATA_DIR . '/openplays.json';
const ADMIN_FILE = DATA_DIR . '/.admin';
const LOCK_FILE  = DATA_DIR . '/.lock';
const UP_FILE    = DATA_DIR . '/upcoming.json';       // live list, edited by admins in the app
const UP_SEED    = DATA_DIR . '/upcoming.seed.json';  // committed starting point, used once when the live file is missing
const LIVE_FILE  = DATA_DIR . '/live.json';           // the one live open play every admin device works on
const LIVE_VER_FILE = DATA_DIR . '/live.ver';         // just the live version number, for cheap polling
const AUDIT_DIR  = DATA_DIR . '/audit';               // one JSON-lines file per open play: every admin device's actions
const CHECKIN_FILE = DATA_DIR . '/.checkin';          // tonight's check-in code and the requests from players' phones
const QRKEY_FILE = DATA_DIR . '/.qrkey';             // the key in the printed QR code; the same every night until an admin replaces it
const CI_LEVELS = ['beginner', 'novice', 'lowint', 'highint', 'advanced'];
const CI_MAX_ITEMS = 200;
const CI_BAD_MAX = 30;                                // wrong codes from one address before it has to wait…
const CI_BAD_SECS = 300;                              // …this long
const MAX_AUDIT_POST = 512 * 1024;
const MAX_AUDIT_FILE = 16 * 1024 * 1024;
const MAX_LIVE_JSON = 2 * 1024 * 1024;
const MAX_RSVP_BYTES = 1024 * 1024;                   // an RSVP page is ~30 KB; stop well before anything silly
const MAX_EVENTS = 60;
/* Fixed admin PIN (optional). Leave empty to let the first PIN entered on the site claim admin (stored in
 * data/.admin). To set or change the PIN by hand, put the SHA-256 hex of the PIN here — on any machine:
 *   node -e "console.log(require('crypto').createHash('sha256').update('YOUR_PIN').digest('hex'))"
 * A PIN set here overrides data/.admin. */
const ADMIN_KEY_FIXED = '';
const MAX_BYTES  = 12 * 1024 * 1024;
const MAX_PHOTOS = 60;
const MAX_SESSION_JSON = 4 * 1024 * 1024;

function out(array $o, int $code = 200): void { http_response_code($code); echo json_encode($o, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES); exit; }
function fail(string $msg, int $code = 400): void { out(['ok' => false, 'error' => $msg], $code); }
function cleanId(?string $s): string { return preg_replace('/[^A-Za-z0-9_-]/', '', (string)$s); }
function adminHash(): ?string { return is_file(ADMIN_FILE) ? trim((string)file_get_contents(ADMIN_FILE)) : null; }
function pinIsSet(): bool { return ADMIN_KEY_FIXED !== '' || adminHash() !== null; }
function keyMatches(string $k): bool {
  if ($k === '') return false;
  if (ADMIN_KEY_FIXED !== '') return hash_equals(strtolower(ADMIN_KEY_FIXED), strtolower($k));
  $h = adminHash(); return $h !== null && password_verify($k, $h);
}
function keyFromRequest(): string {
  // Header first (logged-in admin), else the form field (login/claim). An empty header must fall through.
  $k = (string)($_SERVER['HTTP_X_ADMIN_KEY'] ?? '');
  if ($k === '') $k = (string)($_POST['key'] ?? '');
  return preg_replace('/[^a-f0-9:]/i', '', $k);
}
function requireAdmin(): void {
  if (!keyMatches(keyFromRequest())) { usleep(300000); fail('Admin PIN required', 401); }
}
function requirePost(): void { if ($_SERVER['REQUEST_METHOD'] !== 'POST') fail('POST only', 405); }

/* ---- the JSON file, always edited under a lock ---- */
function withLock(callable $fn) {
  $lk = fopen(LOCK_FILE, 'c'); if (!$lk || !flock($lk, LOCK_EX)) fail('Busy, try again', 503);
  try { return $fn(); } finally { flock($lk, LOCK_UN); fclose($lk); }
}
function readAll(): array {
  if (!is_file(DATA_FILE)) return [];
  $j = json_decode((string)file_get_contents(DATA_FILE));
  return is_array($j) ? $j : [];
}
function writeAll(array $list): void {
  usort($list, fn($a, $b) => (($b->endedAt ?? 0) <=> ($a->endedAt ?? 0)));
  $tmp = DATA_FILE . '.tmp';
  if (file_put_contents($tmp, json_encode(array_values($list), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)) === false) fail('Cannot write data file', 500);
  if (!rename($tmp, DATA_FILE)) fail('Cannot replace data file', 500);
  @chmod(DATA_FILE, 0644);
}
function findIdx(array $list, string $id): int { foreach ($list as $i => $s) if (cleanId((string)($s->id ?? '')) === $id) return $i; return -1; }
function photoList(string $id): array {
  $d = PHOTO_DIR . '/' . $id; $res = [];
  foreach (is_dir($d) ? (glob($d . '/*.jpg') ?: []) : [] as $f) {
    $pid = basename($f, '.jpg');
    $res[] = ['id' => $pid, 'url' => 'data/photos/' . $id . '/' . $pid . '.jpg', 'addedAt' => filemtime($f) * 1000];
  }
  usort($res, fn($a, $b) => $a['addedAt'] <=> $b['addedAt']);
  return $res;
}

/* The committed seed carries no ids, and the app matches a scheduled open play by id — without one, two
 * events look identical and the wrong night gets started. Clean on the way out so every event has one. */
function readUpcoming(): array {
  if (!is_file(UP_FILE) && is_file(UP_SEED)) @copy(UP_SEED, UP_FILE);
  if (!is_file(UP_FILE)) return [];
  $j = json_decode((string)file_get_contents(UP_FILE), true);
  if (!is_array($j)) return [];
  $clean = cleanEvents($j);
  $hadIds = true;
  foreach ($j as $e) if (!is_array($e) || ($e['id'] ?? '') === '') { $hadIds = false; break; }
  if (!$hadIds) {                                   // give the seeded events permanent ids, once
    $tmp = UP_FILE . '.tmp';
    if (file_put_contents($tmp, json_encode($clean, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT)) !== false) {
      @rename($tmp, UP_FILE); @chmod(UP_FILE, 0644);
    }
  }
  return $clean;
}
/* Keep only well-formed events; anything else is dropped rather than stored. */
function cleanEvents(array $in): array {
  $out = [];
  foreach ($in as $e) {
    if (!is_array($e)) continue;
    $start = (string)($e['start'] ?? '');
    if (!preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/', $start)) continue;
    $rsvp = trim((string)($e['rsvp'] ?? ''));
    if ($rsvp !== '' && (!filter_var($rsvp, FILTER_VALIDATE_URL) || !preg_match('#^https?://#i', $rsvp))) $rsvp = '';
    $out[] = [
      'id'    => cleanId((string)($e['id'] ?? '')) ?: ('up_' . bin2hex(random_bytes(4))),
      'title' => mb_substr(trim((string)($e['title'] ?? '')), 0, 120),
      'start' => $start,
      'venue' => mb_substr(trim((string)($e['venue'] ?? '')), 0, 120),
      'rsvp'  => mb_substr($rsvp, 0, 300),
    ];
    if (count($out) >= MAX_EVENTS) break;
  }
  usort($out, fn($a, $b) => strcmp($a['start'], $b['start']));
  return $out;
}

/* ---- the live open play: { version, updatedAt, state } ---- */
/* Decoded as objects, not arrays, so an empty roster {} stays {} on the way back out. */
function readLive(): array {
  if (!is_file(LIVE_FILE)) return ['version' => 0, 'updatedAt' => 0, 'state' => null];
  $j = json_decode((string)file_get_contents(LIVE_FILE));
  if (!is_object($j)) return ['version' => 0, 'updatedAt' => 0, 'state' => null];
  return ['version' => (int)($j->version ?? 0), 'updatedAt' => (int)($j->updatedAt ?? 0), 'state' => $j->state ?? null];
}
function writeLive(array $live): void {
  $tmp = LIVE_FILE . '.tmp';
  if (file_put_contents($tmp, json_encode($live, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)) === false) fail('Cannot write live file', 500);
  if (!rename($tmp, LIVE_FILE)) fail('Cannot replace live file', 500);
  @chmod(LIVE_FILE, 0644);
  if (@file_put_contents(LIVE_VER_FILE, (string)$live['version'], LOCK_EX) === false) @unlink(LIVE_VER_FILE);   // a stale sidecar would hide updates
}
/* Just the version number, so the frequent "anything new?" polls never have to read the whole live file.
 * null when the sidecar is missing or half-written: the caller then falls back to readLive(). */
function liveVersion(): ?int {
  $s = @file_get_contents(LIVE_VER_FILE);
  return ($s === false || !preg_match('/^\d+$/', trim($s))) ? null : (int)trim($s);
}

/* ---- reading the confirmed list off an RSVP page ----
 * The URL is never taken from the request: it comes from the scheduled open play's own saved rsvp field,
 * so this cannot be pointed at anything an admin has not already stored. Public names on a public page.
 */
function fetchPage(string $url): ?string {
  if (!preg_match('#^https?://#i', $url)) return null;
  $host = parse_url($url, PHP_URL_HOST);
  if (!$host) return null;
  $ip = gethostbyname($host);                          // refuse anything that resolves inside the network
  if ($ip !== $host && filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === false) return null;
  $ua = 'RollingPeak/1.0 (+roster import)';
  if (function_exists('curl_init')) {
    $ch = curl_init($url);
    curl_setopt_array($ch, [
      CURLOPT_RETURNTRANSFER => true, CURLOPT_FOLLOWLOCATION => true, CURLOPT_MAXREDIRS => 3,
      CURLOPT_CONNECTTIMEOUT => 5, CURLOPT_TIMEOUT => 10, CURLOPT_USERAGENT => $ua,
    ]);
    $body = curl_exec($ch);
    $code = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);
    if ($body === false || $code >= 400) return null;
    return substr((string)$body, 0, MAX_RSVP_BYTES);
  }
  $ctx = stream_context_create(['http' => ['timeout' => 10, 'user_agent' => $ua, 'follow_location' => 1, 'max_redirects' => 3]]);
  $body = @file_get_contents($url, false, $ctx, 0, MAX_RSVP_BYTES);
  return $body === false ? null : $body;
}
/* Reading an event's own details off its RSVP page, so adding a scheduled open play is just pasting the
 * link. The page shows "Friday, Oct 9 @ 4:00 PM" with no year, so the year is the nearest one on which
 * that date really is that weekday, preferring the upcoming one. */
const RSVP_HOSTS = ['reclub.co'];                     // only these may be fetched by URL
function rsvpHostAllowed(string $url): bool {
  $host = strtolower((string)parse_url($url, PHP_URL_HOST));
  foreach (RSVP_HOSTS as $ok) if ($host === $ok || str_ends_with($host, '.' . $ok)) return true;
  return false;
}
function rsvpYearFor(int $mon, int $day, string $weekday): int {
  $today = new DateTimeImmutable('today');
  $best = null;
  foreach ([-1, 0, 1] as $off) {
    $y = (int)$today->format('Y') + $off;
    if (!checkdate($mon, $day, $y)) continue;
    $d = DateTimeImmutable::createFromFormat('!Y-n-j', $y . '-' . $mon . '-' . $day);
    if (!$d || strcasecmp(substr($d->format('l'), 0, 3), substr($weekday, 0, 3)) !== 0) continue;
    if ($d < $today->modify('-14 days')) continue;    // clearly last year's date
    if ($best === null || $d < $best) $best = $d;
  }
  return $best ? (int)$best->format('Y') : (int)$today->format('Y');
}
function parseRsvpEvent(string $html): array {
  $out = ['title' => '', 'start' => '', 'venue' => ''];
  if (preg_match('/<title>([^<]*)<\/title>/i', $html, $t)) {
    $title = trim(html_entity_decode($t[1], ENT_QUOTES | ENT_HTML5, 'UTF-8'));
    $out['title'] = trim(preg_replace('/^\s*Reclub\s+/i', '', $title));
  }
  // the detail rows: date/time first, then the venue
  preg_match_all('/<p class="text-sm font-semibold"[^>]*>([^<]{1,120})<\/p>/i', $html, $m);
  $rows = array_map(fn($s) => trim(html_entity_decode($s, ENT_QUOTES | ENT_HTML5, 'UTF-8')), $m[1] ?? []);
  foreach ($rows as $i => $row) {
    if (!preg_match('/^(\w{3,9}),\s*(\w{3,9})\s+(\d{1,2})\s*@\s*(\d{1,2}):(\d{2})\s*(AM|PM)$/i', $row, $d)) continue;
    $mon = (int)date('n', strtotime($d[2] . ' 1 2000'));
    if ($mon < 1) continue;
    $hour = (int)$d[4] % 12; if (strcasecmp($d[6], 'PM') === 0) $hour += 12;
    $year = rsvpYearFor($mon, (int)$d[3], $d[1]);
    $out['start'] = sprintf('%04d-%02d-%02dT%02d:%02d', $year, $mon, (int)$d[3], $hour, (int)$d[5]);
    if (isset($rows[$i + 1]) && $rows[$i + 1] !== '') $out['venue'] = mb_substr($rows[$i + 1], 0, 120);
    break;
  }
  return $out;
}
/* The confirmed players sit between the "Confirmed" and "Waitlisted" headings. There is no structured data
 * on the page, so this matches markup and will need revisiting if the RSVP site is redesigned. It fails
 * quietly — an empty list, never a wrong one. */
function parseRsvpNames(string $html): array {
  $start = stripos($html, 'Confirmed');
  if ($start === false) return ['names' => [], 'guests' => 0];
  $end = stripos($html, 'Waitlisted', $start);
  $block = $end === false ? substr($html, $start) : substr($html, $start, $end - $start);
  $names = []; $extra = 0;
  if (preg_match_all('/<p class="[^"]*truncate[^"]*"[^>]*>([^<]{1,60})<\/p>/i', $block, $m)) {
    foreach ($m[1] as $raw) {
      $d = html_entity_decode($raw, ENT_QUOTES | ENT_HTML5, 'UTF-8');
      $n = preg_replace('/\s+/u', ' ', $d);             // null here means the page was not valid UTF-8
      $n = trim($n === null ? $d : $n);
      if ($n === '' || preg_match('/^\+\d+$/', $n) || mb_strlen($n) > 40) continue;
      // Some entries read "Ken +1": that is one player who brought a guest, not a player called "Ken +1".
      if (preg_match('/^(.*?)\s*\+(\d+)$/u', $n, $t) && trim($t[1]) !== '') { $n = trim($t[1]); $extra += (int)$t[2]; }
      $names[] = $n;
    }
  }
  $guests = $extra;
  if (preg_match_all('/>\+(\d+)</', $block, $g)) foreach ($g[1] as $x) $guests += (int)$x;
  // The heading says how many are confirmed. Not every one of them has a name on the page — some tiles are
  // blank — so report the total and let the app say how many it could actually read.
  $total = 0;
  if (preg_match('/Confirmed[^0-9]{0,40}(\d+)/i', $block, $c)) $total = (int)$c[1];
  return ['names' => $names, 'guests' => $guests, 'total' => $total];
}

/* ---- self check-in ----
 * Phones never write the live open play. They leave a request here; an admin device picks it up, runs it through the
 * app's own check-in, and records the outcome in state.ciDone. saveLive then clears the requests that are done, in the
 * same locked step, so a request is neither lost nor run twice. Everything belongs to one open play: a new one starts
 * empty with a new code. The printed QR carries a key of its own (data/.qrkey) that works in every open play, so it is
 * printed once. Both are dot files, which data/.htaccess never serves.
 * All of these are called inside withLock(). */
function ciLiveSession(): ?object {
  $st = readLive()['state'] ?? null;
  $s = is_object($st) ? ($st->session ?? null) : null;
  return is_object($s) && !empty($s->active) && isset($s->id) ? $st : null;
}
function ciNewCode(string $not = ''): string { do { $c = (string)random_int(1000, 9999); } while ($c === $not); return $c; }
function ciKey(bool $new = false): string {
  $k = !$new && is_file(QRKEY_FILE) ? trim((string)file_get_contents(QRKEY_FILE)) : '';
  if (preg_match('/^[a-f0-9]{12}$/', $k)) return $k;
  $k = bin2hex(random_bytes(6)); $tmp = QRKEY_FILE . '.tmp';
  if (file_put_contents($tmp, $k) === false) fail('Cannot save the QR key', 500);
  @chmod($tmp, 0600);
  if (!rename($tmp, QRKEY_FILE)) fail('Cannot save the QR key', 500);
  return $k;
}
function ciLoad(string $sid): array {
  $b = is_file(CHECKIN_FILE) ? json_decode((string)file_get_contents(CHECKIN_FILE), true) : null;
  if (is_array($b) && ($b['sid'] ?? '') === $sid) return $b;
  $b = ['sid' => $sid, 'code' => ciNewCode(), 'big' => 'none', 'items' => [], 'phones' => [], 'bad' => [], 'lead' => null];
  ciSave($b);
  return $b;
}
function ciSave(array $b): void {
  $tmp = CHECKIN_FILE . '.tmp';
  if (file_put_contents($tmp, json_encode($b, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)) === false) fail('Cannot write the check-in file', 500);
  @chmod($tmp, 0600);
  if (!rename($tmp, CHECKIN_FILE)) fail('Cannot replace the check-in file', 500);
}
function ciNo(string $reason, string $msg): array { return ['ok' => false, 'reason' => $reason, 'error' => $msg]; }
/* null when the code is right, otherwise the refusal. Counts wrong tries per address, so the code cannot be guessed. */
function ciCheckCode(array &$b, string $code): ?array {
  $ip = substr(hash('sha256', $b['sid'] . '|' . ($_SERVER['REMOTE_ADDR'] ?? '')), 0, 16); $now = time();
  foreach ($b['bad'] as $k => $v) if ($now - $v[1] > CI_BAD_SECS) unset($b['bad'][$k]);
  $n = $b['bad'][$ip][0] ?? 0;
  if ($n >= CI_BAD_MAX) return ciNo('wait', 'Too many wrong codes. Wait a few minutes, or ask the organizer to check you in.');
  if ($code !== '' && (hash_equals((string)$b['code'], $code) || hash_equals(ciKey(), $code))) return null;
  $b['bad'][$ip] = [$n + 1, $b['bad'][$ip][1] ?? $now];
  ciSave($b);
  return ciNo('code', 'That code does not work. Scan the QR code at the venue again, or ask the organizer for tonight\'s code.');
}
function ciToken(): string {
  $t = (string)($_POST['token'] ?? '');
  if (!preg_match('/^[a-f0-9]{32}$/', $t)) fail('Bad token');
  return hash('sha256', $t);
}
function ciAdminView(array $b, bool $lead): array {
  $items = array_map(function ($i) { unset($i['tok']); return $i; }, array_values($b['items']));
  return ['ok' => true, 'sid' => $b['sid'], 'code' => $b['code'], 'key' => ciKey(), 'big' => $b['big'], 'items' => $items,
          'phones' => array_map('strval', array_keys($b['phones'])), 'lead' => $lead];
}
/* Clear the requests this version of the open play has dealt with. A player added from "I'm not listed" gets the phone that asked. */
function ciPrune(object $st): void {
  $done = $st->ciDone ?? null; $sid = (string)($st->session->id ?? '');
  if (!is_object($done) || !is_file(CHECKIN_FILE)) return;
  $b = json_decode((string)file_get_contents(CHECKIN_FILE), true);
  if (!is_array($b) || ($b['sid'] ?? '') !== $sid || !$b['items']) return;
  $keep = [];
  foreach ($b['items'] as $i) {
    $d = $done->{$i['id']} ?? null;
    if (!is_object($d)) { $keep[] = $i; continue; }
    if ($i['type'] === 'new' && !empty($d->pid)) $b['phones'][(string)$d->pid] = $i['tok'];
  }
  if (count($keep) === count($b['items'])) return;
  $b['items'] = $keep;
  ciSave($b);
}

if (!is_dir(PHOTO_DIR) && !mkdir(PHOTO_DIR, 0755, true)) fail('data/photos folder missing and cannot be created', 500);

$action = $_GET['action'] ?? $_POST['action'] ?? '';
switch ($action) {
  case 'status':
    out(['server' => true, 'pin' => pinIsSet()]);

  case 'claim':
    requirePost();
    if (pinIsSet()) fail('An admin PIN already exists', 409);
    $k = keyFromRequest(); if (strlen($k) < 8) fail('Bad key');
    if (file_put_contents(ADMIN_FILE, password_hash($k, PASSWORD_DEFAULT), LOCK_EX) === false) fail('Cannot save PIN', 500);
    @chmod(ADMIN_FILE, 0600);
    out(['ok' => true]);

  case 'login':
    requirePost();
    if (!pinIsSet()) out(['ok' => false, 'reason' => 'nopin']);
    if (keyMatches(keyFromRequest())) out(['ok' => true]);
    usleep(300000); out(['ok' => false, 'reason' => 'wrong']);

  case 'publish':
    requirePost(); requireAdmin();
    $raw = (string)($_POST['session'] ?? '');
    if ($raw === '' || strlen($raw) > MAX_SESSION_JSON) fail('Bad session payload');
    $s = json_decode($raw);
    if (!is_object($s) || !isset($s->id)) fail('Bad session payload');
    $id = cleanId((string)$s->id); if ($id === '' || $id === 'live') fail('Bad session id');
    $photos = withLock(function () use ($s, $id) {
      $list = readAll(); $i = findIdx($list, $id);
      $s->photos = photoList($id);                  // the server owns the photo list
      if ($i >= 0) $list[$i] = $s; else $list[] = $s;
      writeAll($list);
      return $s->photos;
    });
    out(['ok' => true, 'photos' => $photos]);

  case 'delete':
    requirePost(); requireAdmin();
    $id = cleanId($_POST['id'] ?? ''); if ($id === '') fail('Bad session id');
    withLock(function () use ($id) {
      $list = readAll(); $i = findIdx($list, $id);
      if ($i >= 0 && !empty($list[$i]->locked)) fail('This open play is locked — unlock it first', 409);
      if ($i >= 0) { array_splice($list, $i, 1); writeAll($list); }
      $d = PHOTO_DIR . '/' . $id;
      if (is_dir($d)) { foreach (glob($d . '/*') ?: [] as $f) @unlink($f); @rmdir($d); }
      @unlink(AUDIT_DIR . '/' . $id . '.jsonl');
    });
    out(['ok' => true]);

  case 'auditAdd':
    requirePost(); requireAdmin();
    $id = cleanId((string)($_POST['id'] ?? '')); if ($id === '' || $id === 'live') fail('Bad session id');
    $raw = (string)($_POST['entries'] ?? '');
    if ($raw === '' || strlen($raw) > MAX_AUDIT_POST) fail('Bad audit payload');
    $list = json_decode($raw);
    if (!is_array($list)) fail('Bad audit payload');
    if (!is_dir(AUDIT_DIR) && !mkdir(AUDIT_DIR, 0755, true)) fail('data/audit folder cannot be created', 500);
    $f = AUDIT_DIR . '/' . $id . '.jsonl';
    if (is_file($f) && filesize($f) > MAX_AUDIT_FILE) fail('The audit for this open play is full', 413);
    $lines = '';
    foreach ($list as $e) if (is_object($e)) $lines .= json_encode($e, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
    if ($lines !== '' && file_put_contents($f, $lines, FILE_APPEND | LOCK_EX) === false) fail('Could not save the audit', 500);
    out(['ok' => true]);

  case 'auditGet':
    requirePost(); requireAdmin();
    $id = cleanId((string)($_POST['id'] ?? '')); if ($id === '') fail('Bad session id');
    $f = AUDIT_DIR . '/' . $id . '.jsonl'; $entries = [];
    if (is_file($f)) foreach ((file($f, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: []) as $line) {
      $e = json_decode($line); if (is_object($e)) $entries[] = $e;
    }
    usort($entries, fn($a, $b) => (($a->t ?? 0) <=> ($b->t ?? 0)));
    out(['ok' => true, 'entries' => $entries]);

  case 'upload':
    requirePost(); requireAdmin();
    $id = cleanId($_POST['id'] ?? ''); if ($id === '' || $id === 'live') fail('Bad session id');
    if (!isset($_FILES['file']) || $_FILES['file']['error'] !== UPLOAD_ERR_OK) fail('No file received');
    $f = $_FILES['file'];
    if ($f['size'] > MAX_BYTES) fail('File too large');
    $info = @getimagesize($f['tmp_name']);
    if (!$info || !in_array($info[2], [IMAGETYPE_JPEG, IMAGETYPE_PNG, IMAGETYPE_WEBP, IMAGETYPE_GIF], true)) fail('Not an image');
    if (count(photoList($id)) >= MAX_PHOTOS) fail('Photo limit reached for this open play');
    $d = PHOTO_DIR . '/' . $id;
    if (!is_dir($d) && !mkdir($d, 0755, true)) fail('Cannot create folder', 500);
    $pid = 'ph_' . (int)round(microtime(true) * 1000) . '_' . bin2hex(random_bytes(3));
    $dest = $d . '/' . $pid . '.jpg'; $saved = false;
    if (function_exists('imagecreatefromstring')) {          // re-encode so only a real JPEG lands on disk
      $img = @imagecreatefromstring((string)file_get_contents($f['tmp_name']));
      if ($img) { $saved = imagejpeg($img, $dest, 82); imagedestroy($img); }
    }
    if (!$saved) {
      if ($info[2] !== IMAGETYPE_JPEG) fail('Server cannot convert this image; upload a JPEG');
      $saved = move_uploaded_file($f['tmp_name'], $dest);
    }
    if (!$saved) fail('Could not write file', 500);
    @chmod($dest, 0644);
    $photos = withLock(function () use ($id) {
      $list = readAll(); $i = findIdx($list, $id);
      if ($i < 0) { $list[] = (object)['id' => $id, 'photos' => []]; $i = count($list) - 1; }
      $list[$i]->photos = photoList($id);
      writeAll($list);
      return $list[$i]->photos;
    });
    out(['ok' => true, 'photos' => $photos]);

  case 'deletePhoto':
    requirePost(); requireAdmin();
    $id = cleanId($_POST['id'] ?? ''); $pid = cleanId($_POST['photo'] ?? '');
    if ($id === '' || $pid === '') fail('Bad id');
    $p = PHOTO_DIR . '/' . $id . '/' . $pid . '.jpg';
    if (is_file($p)) unlink($p);
    $photos = withLock(function () use ($id) {
      $list = readAll(); $i = findIdx($list, $id);
      if ($i >= 0) { $list[$i]->photos = photoList($id); writeAll($list); return $list[$i]->photos; }
      return [];
    });
    $d = PHOTO_DIR . '/' . $id; if (is_dir($d) && !glob($d . '/*')) @rmdir($d);
    out(['ok' => true, 'photos' => $photos]);

  case 'upcoming':
    out(['events' => readUpcoming()]);

  case 'saveUpcoming':
    requirePost(); requireAdmin();
    $raw = (string)($_POST['events'] ?? '');
    if ($raw === '' || strlen($raw) > 512 * 1024) fail('Bad events payload');
    $in = json_decode($raw, true);
    if (!is_array($in)) fail('Bad events payload');
    $events = cleanEvents($in);
    $saved = withLock(function () use ($events) {
      $tmp = UP_FILE . '.tmp';
      if (file_put_contents($tmp, json_encode($events, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT)) === false) fail('Cannot write events', 500);
      if (!rename($tmp, UP_FILE)) fail('Cannot replace events file', 500);
      @chmod(UP_FILE, 0644);
      return $events;
    });
    out(['ok' => true, 'events' => $saved]);

  case 'rsvpLookup':
    requirePost(); requireAdmin();
    $url = trim((string)($_POST['url'] ?? ''));
    if ($url === '' || !preg_match('#^https://#i', $url)) fail('Paste the full https link');
    if (!rsvpHostAllowed($url)) fail('Only ' . implode(', ', RSVP_HOSTS) . ' links can be read');
    $html = fetchPage($url);
    if ($html === null) fail('Could not reach that page', 502);
    out(['ok' => true] + parseRsvpEvent($html) + parseRsvpNames($html));

  case 'rsvp':
    requirePost(); requireAdmin();
    $id = cleanId($_POST['id'] ?? ''); if ($id === '') fail('Bad open play id');
    $ev = null;
    foreach (readUpcoming() as $e) if (cleanId((string)($e['id'] ?? '')) === $id) { $ev = $e; break; }
    if ($ev === null) fail('That open play is not on the schedule', 404);
    $url = trim((string)($ev['rsvp'] ?? ''));
    if ($url === '') fail('That open play has no RSVP link');
    $html = fetchPage($url);
    if ($html === null) fail('Could not reach the RSVP page', 502);
    out(['ok' => true] + parseRsvpNames($html));

  case 'live':
    $v = $_GET['v'] ?? null;
    if ($v !== null && liveVersion() === (int)$v) out(['version' => (int)$v, 'same' => true]);
    $live = readLive();
    if ($v !== null && (int)$v === $live['version']) out(['version' => $live['version'], 'same' => true]);
    out($live);

  case 'saveLive':
    requirePost(); requireAdmin();
    $raw = (string)($_POST['state'] ?? '');
    if ($raw === '' || strlen($raw) > MAX_LIVE_JSON) fail('Bad live payload');
    $st = json_decode($raw);
    if (!is_object($st) || !isset($st->players) || !isset($st->queue) || !isset($st->courts)) fail('Bad live payload');
    $base = (int)($_POST['base'] ?? -1);
    $res = withLock(function () use ($st, $base) {
      $cur = readLive();
      if ($base !== $cur['version']) return ['ok' => false, 'conflict' => true] + $cur;
      $live = ['version' => $cur['version'] + 1, 'updatedAt' => (int)round(microtime(true) * 1000), 'state' => $st];
      writeLive($live);
      ciPrune($st);
      return ['ok' => true, 'version' => $live['version'], 'updatedAt' => $live['updatedAt']];
    });
    out($res, $res['ok'] ? 200 : 409);

  case 'ciCode':
    requirePost();
    $code = (string)($_POST['code'] ?? '');
    $res = withLock(function () use ($code) {
      $st = ciLiveSession(); if (!$st) return ciNo('closed', 'No open play is running right now.');
      $b = ciLoad((string)$st->session->id);
      return ciCheckCode($b, $code) ?? ['ok' => true, 'sid' => $b['sid']];
    });
    if (!$res['ok']) usleep(300000);
    out($res);

  case 'ciSend':
    requirePost();
    $tok = ciToken();
    $type = (string)($_POST['type'] ?? ''); if (!in_array($type, ['in', 'new', 'bench', 'back', 'out', 'game', 'nogame'], true)) fail('Bad request type');
    $code = (string)($_POST['code'] ?? ''); $pid = cleanId((string)($_POST['player'] ?? '')); $level = (string)($_POST['level'] ?? '');
    if (($type === 'in' || $type === 'new') && !in_array($level, CI_LEVELS, true)) fail('Pick a category');
    $name = '';
    if ($type === 'new') {
      $name = trim((string)preg_replace('/[\s\p{C}<>]+/u', ' ', (string)($_POST['name'] ?? '')));
      if ($name === '' || mb_strlen($name) > 40) fail('Type your name (up to 40 characters)');
    }
    $with = $type === 'game' ? array_values(array_unique(array_filter(array_map('cleanId', explode(',', (string)($_POST['with'] ?? '')))))) : [];   // a game to set up: the other three
    if ($type === 'game' && (count($with) !== 3 || in_array($pid, $with, true))) fail('Pick 3 other players');
    $res = withLock(function () use ($tok, $type, $code, $pid, $level, $name, $with) {
      $st = ciLiveSession(); if (!$st) return ciNo('closed', 'No open play is running right now.');
      $b = ciLoad((string)$st->session->id);
      $mine = $pid !== '' && ($b['phones'][$pid] ?? '') === $tok;
      if (!$mine) { $no = ciCheckCode($b, $code); if ($no) return $no; }
      if ($type === 'new') {
        foreach ((array)($st->players ?? []) as $p) if (mb_strtolower(trim((string)($p->name ?? ''))) === mb_strtolower($name)) return ciNo('exists', 'That name is already on the list. Find it and tap it.');
      } else {
        if ($pid === '' || !isset($st->players->{$pid})) return ciNo('gone', 'That player is not on the list any more.');
        if (isset($b['phones'][$pid]) && !$mine) return ciNo('taken', 'Another phone already checked in with this name. Ask the organizer to reset it.');
        if (!$mine && $type !== 'in') return ciNo('gone', 'This phone is no longer linked to that player.');
        foreach ($with as $w) if (!isset($st->players->{$w})) return ciNo('with', 'One of those players is not on the list any more. Pick again.');
        $b['phones'][$pid] = $tok;
      }
      $b['items'] = array_values(array_filter($b['items'], fn($i) => !($i['tok'] === $tok && $i['type'] === ($type === 'nogame' ? 'game' : $type))));   // asked twice: the last one counts
      if ($type === 'nogame') { ciSave($b); return ['ok' => true, 'id' => '', 'sid' => $b['sid']]; }
      if (count($b['items']) >= CI_MAX_ITEMS) return ciNo('full', 'Too many requests are waiting. Ask the organizer to check you in.');
      $id = 'r' . bin2hex(random_bytes(6));
      $b['items'][] = ['id' => $id, 'type' => $type, 'pid' => $type === 'new' ? '' : $pid, 'name' => $name, 'level' => $level, 'at' => (int)round(microtime(true) * 1000), 'tok' => $tok] + ($with ? ['with' => $with] : []);
      ciSave($b);
      return ['ok' => true, 'id' => $id, 'sid' => $b['sid']];
    });
    out($res);

  case 'ciLeave':
    requirePost();
    $tok = ciToken(); $pid = cleanId((string)($_POST['player'] ?? ''));
    withLock(function () use ($tok, $pid) {
      $st = ciLiveSession(); if (!$st) return;
      $b = ciLoad((string)$st->session->id);
      if ($pid !== '' && ($b['phones'][$pid] ?? '') === $tok) unset($b['phones'][$pid]);
      $b['items'] = array_values(array_filter($b['items'], fn($i) => $i['tok'] !== $tok));
      ciSave($b);
    });
    out(['ok' => true]);

  case 'ciInbox':
  case 'ciSet':
    requirePost(); requireAdmin();
    $dev = substr(cleanId((string)($_POST['dev'] ?? '')), 0, 40); $op = $action === 'ciSet' ? (string)($_POST['op'] ?? '') : '';
    $value = (string)($_POST['value'] ?? '');
    out(withLock(function () use ($dev, $op, $value) {
      if ($op === 'key') ciKey(true);
      $st = ciLiveSession(); if (!$st) return ciNo('closed', 'No open play is running right now.') + ['key' => ciKey()];   // the QR can be printed any day
      $b = ciLoad((string)$st->session->id); $was = json_encode($b);
      if ($op === 'code') $b['code'] = ciNewCode((string)$b['code']);
      if ($op === 'big' && in_array($value, ['none', 'auto', 'on', 'off'], true)) $b['big'] = $value;
      if ($op === 'reset') unset($b['phones'][cleanId($value)]);
      // One admin device at a time runs the requests that need no decision, so two never do the same one.
      $now = time(); $l = $b['lead'];
      $lead = $dev !== '' && (!$l || $l['dev'] === $dev || $now - $l['at'] > 8);
      if ($lead && (!$l || $l['dev'] !== $dev || $now - $l['at'] >= 3)) $b['lead'] = ['dev' => $dev, 'at' => $now];
      if (json_encode($b) !== $was) ciSave($b);
      return ciAdminView($b, $lead);
    }));

  default:
    fail('Unknown action', 404);
}
