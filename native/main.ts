import { showCursor } from "./cursor.js";
import { withLanguageRender as __l10nRender } from "./l10n/menu.js";
// StarHermit Chess: the entry module the StarHermit engine runs
// (starhermit.txt engine.entry), natively in the Windows client and in
// browsers on the engine's web runtime; both speak to the same server.js.
import { frame, onRender, onStart, onUpdate } from "starhermit:engine";
import { Color, PerspectiveCamera, renderer, scene } from "starhermit:scene";
import { onAction, onKey, onPointerButton, onPointerMove, onTouch } from "starhermit:input";
import * as ui from "starhermit:ui";
import { launchContext, onPlayerChange, onSessionEnded, player, sessions } from "starhermit:platform";
import { PALETTE } from "./board.js";
import { AnalyticsScreen } from "./analytics.js";
import { ClubScreen } from "./club.js";
import { ChessEventScreen } from "./events.js";
import { EndgameScreen } from "./endgames.js";
import { T } from "./i18n.js";
import { PuzzleScreen } from "./puzzles.js";
import { ReplayScreen } from "./replay.js";
import { loadSfx } from "./sfx.js";
import { drawToasts, nav, screen, show, toast } from "./shell.js";
import { setTheme } from "./style.js";
import { updateStarfield } from "./starfield.js";
import { StudyScreen } from "./study.js";
import { TableScreen } from "./table.js";

nav.club = () => show(new ClubScreen());
nav.table = (sessionId) => show(new TableScreen(sessionId));
nav.practice = (resume, start960, bot) => show(new TableScreen(null, resume, start960, bot));
nav.puzzles = () => show(new PuzzleScreen());
nav.events = (sessionId, archived) => show(new ChessEventScreen(sessionId, archived));
nav.endgames = () => show(new EndgameScreen());
nav.study = () => show(new StudyScreen());
nav.analytics = (page) => show(new AnalyticsScreen(page));
nav.replay = (sessionId) => show(new ReplayScreen(sessionId));

// The club's backdrop (starfield.ts) is the only 3D: pieces up to 70 units away.
const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 80);
renderer.camera = camera;
scene.background = new Color(PALETTE.bg);

onStart(() => {
  showCursor();
  setTheme();
  void loadSfx(); // the board needs no sound to start; clips load behind it
  nav.club();
  // Launched for a session (an invite accepted on the dashboard): open its
  // table once, if it is still on.
  const sessionId = launchContext()?.sessionId;
  if (sessionId && player()) {
    sessions.get(sessionId).then((s) => { if (s && s.status === "active") nav.table(sessionId); }, () => { /* stay in the club */ });
  }
});

onPlayerChange(() => nav.club());
onSessionEnded((reason) => {
  toast(reason === "terms-required" ? T("Accept the updated terms in StarHermit to keep playing.") : T("Your session has expired."), true);
});

// A press outside the widgets goes to the screen (the board); a press on a
// widget tells the screen too, so the board gives the keyboard back. Touch and the
// mouse can both report one tap, so a pointer press right after a touch is skipped.
let lastTouch = -1;
let touchDragging = false;
let pointerDragging = false;
onTouch((e) => {
  if (!e.primary) return;
  if (e.phase === "start") {
    if (ui.pointerOver()) { screen()?.widgetPress?.(); return; }
    lastTouch = performance.now();
    touchDragging = true;
    screen()?.press?.(e.x, e.y);
  } else if (e.phase === "move") {
    if (touchDragging) screen()?.drag?.(e.x, e.y);
  } else {
    if (touchDragging) {
      touchDragging = false;
      screen()?.release?.(e.x, e.y);
    }
  }
});
onPointerButton((e) => {
  if (e.button !== 0) return;
  if (e.pressed) {
    if (ui.pointerOver()) { screen()?.widgetPress?.(); return; }
    if (performance.now() - lastTouch < 600) return;
    pointerDragging = true;
    screen()?.press?.(e.x, e.y);
  } else if (pointerDragging) {
    pointerDragging = false;
    screen()?.release?.(e.x, e.y);
  }
});
onPointerMove((x, y) => {
  if (pointerDragging) screen()?.drag?.(x, y);
});
onAction((e) => { if (e.pressed) screen()?.action?.(e.action); });
onKey((e) => { if (e.pressed && !e.repeat) screen()?.key?.(e.code); });

onUpdate((dt) => {
  const { width, height } = frame();
  if (height > 0 && Math.abs(camera.aspect - width / height) > 1e-3) { camera.aspect = width / height; camera.updateProjectionMatrix(); }
  // The pieces drift behind the signed-in club; the landing has its key art.
  updateStarfield(dt, screen() instanceof ClubScreen && !!player(), camera);
  screen()?.update();
});
onRender(__l10nRender(() => { drawToasts(); }));

// localization-runtime:menu
import { installLanguageMenu as __installLanguageMenu } from "./l10n/menu.js";
__installLanguageMenu(false);
