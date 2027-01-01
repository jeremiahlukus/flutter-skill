---
name: drive
description: Walk a running Flutter debug app from the shell with tool/drive/drive.mjs - read what is on screen, tap by text or by key, type, go back, scroll, take pictures. Use when a task says to look at an app running, walk a flow, check a fix on the simulator, take screenshots of a screen, or try to break one, in any of our apps that start from tool/main_dev.dart. No MCP server is needed.
---

# Drive a running app

**State, 31 Dec 2026: proven on a simulator, on two apps.** `tool/drive/selftest.sh`
passes against this repo's test app, and every command in the table below was run on
one of our template apps (go_router, `material_ui`, the pub.dev bridge 0.9.37) started
from `tool/main_dev.dart`: onboarding, a bend worked on the keypad, a bend saved by
typing its name, settings scrolled to its end, the saved list, and the pictures looked
at. Not proven: a real phone, `SWITCH` and `SLIDER` in the dump, and the break tests
(`dtap`, `mtap`, `ftap`, `multi`) beyond that they run and the app survives them.

One file, `tool/drive/drive.mjs` (Node 22 or later, nothing to install). It talks to
the app's VM service and uses the `flutter_skill` bridge the app registers in
`tool/main_dev.dart`. It came from FlowJitsu's `tool/qa/fj.mjs`, which ran many QA passes.

## Start the app so it can be driven

```sh
flutter run -t tool/main_dev.dart --debug --vm-service-port=50123 \
  --disable-service-auth-codes > ~/dev/<app>-qa/run.log 2>&1 &
export DRIVE_LOG=~/dev/<app>-qa/run.log
drive() { node ~/dev/flutter-skill/tool/drive/drive.mjs "$@"; }
```

The `drive` function lasts for one shell call: define it again in each, or write the
`node ...drive.mjs` command out.

The driver reads the address from the last "VM Service ... available at" line of that
log; `DRIVE_URI` gives it directly. Never `flutter-skill launch` or `init`: they patch
`lib/main.dart`. Stop the app when done (`kill` the `flutter run` you started); never
end a task with it attached.

## Commands

Chain them with a lone `,`. A step that cannot be done prints one line and the run
stops there with exit 1.

| Command | Does |
|---|---|
| `dump [regex]` | visible, top-most texts with their centre, `x,y text`. Fields show as `EDIT[text]` (`*` when focused), and `SWITCH[true]`, `CHECK[...]`, `SLIDER[...]`, `TIP[tooltip]`. `SWITCH` and `SLIDER` have not been seen on an app yet. An icon-only button shows as its tooltip: `tap '^TIP\[Settings\]'` |
| `texts [regex]` | the same as JSON |
| `tap <regex> [nth]` | tap the nth text that matches |
| `key <ValueKey>` | tap the widget with that key (every control in our apps has one). When the key is mounted twice it taps the one a tap can reach; one that is under another page or scrolled away is NOT FOUND |
| `at <x> <y>` | tap a point |
| `type <text>` | set the focused field's text; `submit` presses its keyboard action. With no field focused the bridge still answers "typed: system_channel" and nothing is typed: tap the field first and dump after |
| `back` | pop, like the system Back; on the first page it is a failed step |
| `swipe x1 y1 x2 y2 [ms]` | drag, then wait for the list to stop (a page that scrolls by itself is said after 6 seconds and the run goes on); `see <regex>` and `seeup <regex>` scroll until a text is on screen, clear of the bars, or at the end of the list anywhere a tap reaches |
| `go <route>`, `push <route>` | go_router, for apps that use it |
| `shot <file.png>` | the app's own picture of the screen |
| `simshot <file.png> [device]` | the simulator's picture, system bars included |
| `dtap`, `mtap`, `ftap`, `multi` | the break tests: two taps, n at once, n complete taps in one frame |
| `wait <ms>`, `ext <name> k=v`, `eval <lib> <expr>` | sleep; any bridge extension; a Dart expression |

```sh
drive dump , key email_field , type 'qa@example.com' , tap '^Continue$' , shot shots/f01_2.png
```

## Habits

- A key is NOT FOUND when its widget is not on this screen: dump, and tap the text or the
  `TIP[...]` you see. `go` replaces the stack, so `back` after it has nowhere to go; `push`
  keeps it.
- Dump once, then act. Anchor a text (`'^Save$'`): "Save" also matches "Save draft".
- Look at every picture you take. A description of a picture is not evidence.
- After a step, dump again and check the screen says what the step should have caused.
- The rules of a QA pass (the baseline, the test account, never a developer tile, the
  results table) are the fleet's `flow-qa` skill. This skill is only the hands.

## What it cannot do

- Apple's own screens (purchase sheet, photo picker, share sheet, a permission alert):
  the app's VM service does not see them. `simshot` shows them; XCUITest presses them.
- The soft keyboard: `type` sets the text without it, and a simulator with a hardware
  keyboard does not show it, so nothing about the keyboard covering a field is judged.
- A release build: there is no VM service in one.
