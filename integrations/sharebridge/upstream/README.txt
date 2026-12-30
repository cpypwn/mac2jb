ShareBridge 1.0
===============

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/A4G12CDTMO)

Pass game UPDATES between Nintendo Switch consoles, and between a console and a PC,
on the same network or far apart. ShareBridge uses the consoles' own "Match Version
with Local Users" transfer, so the console itself builds, checks and installs the
update; ShareBridge only connects the two sides.

What it can do:

- Console to console: one console sends a game update, the other receives and installs
  it. Same Wi-Fi, or far apart through the PC server.
- PC to console: send an update file (.nsp) from your PC to a console.
- Console to PC: save the update a console has as an .nsp file on your PC
  (Switch 1 and Switch 2 updates).

What it won't do:

- Whole games or DLC. Only updates, and only for games the receiving console already
  has (installed, or its cartridge used on that console before).
- Modified updates. The receiving console checks every file and Nintendo signature
  itself; anything changed is refused.
- Switch 2 updates on a Switch 1: a Switch 1 can't use them, so it refuses them.


What you need
-------------

Consoles (each console that takes part):

- Switch 1: Atmosphere with the homebrew menu.
- Switch 2: kaiHEN with the homebrew menu.
- The ShareBridge app: copy the folder from "SD card (Switch 1)" or
  "SD card (Switch 2)" to the root of that console's SD card, so this file exists:
      sdmc:/switch/ShareBridge/ShareBridge.nro

PC (for anything except two consoles on the same network):

- Python 3.9 or newer (python.org; on Windows tick "Add python.exe to PATH" when
  installing). Nothing else to install.
- For far-away consoles: the "ssh" program, which Windows 10/11, macOS and Linux already
  have. The server uses it to open a free Pinggy tunnel (no account needed).
- Optional: prod.keys from your own Switch 1, put next to the server. With it the server
  checks Switch 1 update files more thoroughly and can tell whether a game also has a
  separate Switch 2 version. It also needs the Python package "cryptography"
  (pip install cryptography). Without prod.keys everything still works.


The PC server
-------------

Double-click "Start ShareBridge (Windows).bat" (Windows), "Start ShareBridge (Mac).command"
(macOS), or run "sh start-sharebridge.sh" (Linux). A menu asks what you want to do:

    1. Send an update from this PC to a console
    2. Save an update from a console onto this PC
    3. Pass an update from one console to another
    4. Learn how ShareBridge works
    5. Quit

Put the .nsp files you want to send in the PC folder, next to the server. Updates you
save from a console land there too. Then the server asks where the console is (same
network, or far away) and shows a box with what to type on the console:

    L    until it says RELAY
    R    relay address: 192.168.1.20:55570
    ZR   room code:     482913
    Y    receive (or X to send)

Keep the window open until the console says it's done; press Enter to go back to the
menu. If Windows asks about the firewall, allow Python on private networks.
Everything the server does is also written to sharebridge-log.txt next to it.

Don't rename update files: without prod.keys the server reads the update's ID and
version from the file name ("Game [0100F4C009322800][v327680].nsp") or from the
.cnmt.xml inside it.


On the console
--------------

Start the homebrew menu through a DIFFERENT game than the one you are updating, then
start ShareBridge. On a Switch 2 (kaiHEN), use a game without RomFS mods, or the on-screen
keyboard freezes.

    L    switch between RELAY (through the PC server) and DIRECT (two consoles on the
         same network, no PC: the receiver types the sender's IP, shown on the sender)
    R    type the relay address (or, in DIRECT, the sender's IP)
    ZR   type the room code
    X    SEND an update: pick the game
    Y    RECEIVE an update: check what is offered, then A to install it

During a transfer both consoles show the progress, the speed and the time left. B cancels.
The consoles don't dim or sleep by themselves during a transfer. If a console sleeps
anyway, the transfer stops on both sides: restart the consoles and start again.

A sending console far away keeps going through short connection drops (the screen says
RECONNECTING; just wait). Every 50 minutes the server replaces its tunnel and moves a
far-away sending console to the new address by itself. If the server shows NEW ADDRESS,
press R on the far console and type it.


Troubleshooting
---------------

- "the relay refused: check the room code": type the room code the PC window shows.
  Every time the server starts, it picks a new one.
- "can't reach the relay" / "no answer after 10 s": check the address, that the PC window
  is still open, and that the PC's firewall lets Python in (Linux with ufw:
  sudo ufw allow 55570/tcp).
- A transfer stopped or failed: restart the receiving console before trying again. The
  system can keep its only transfer slot busy until a restart.
- Error 2211-0525 right after pressing A: boot the console into Maintenance Mode once
  (hold Volume Up + Volume Down while turning it on), do NOT reset anything, and exit.
- "this game has a separate Switch 2 version" when receiving: Nintendo's own update
  sharing refuses Switch 1 updates for these games on a Switch 2. B cancels (recommended).
  Get the Switch 2 update instead.
- Logs: sdmc:/switch/ShareBridge/log.txt on each console, sharebridge-log.txt next to the
  PC server. Send them along when you ask for help.


How it works
------------

The consoles share updates locally with a plain TCP exchange on port 55556 (the receiving
console asks for the update's files one by one; the sending console's system answers).
ShareBridge replaces the local-wireless handshake with its own and asks the system for the
transfer (ns RequestSendApplication / RequestReceiveApplication / CommitReceiveApplication).

Through the server, both consoles connect OUT to it, so no router settings are needed. The
sending app passes its system's transfer through its link to the server; that link survives
dropped connections and tunnel changes. The receiving console's system connects to the
server itself. (A console's connections to its own address can be capped at 40 KB/s, which
made earlier versions crawl on some consoles.) When the PC sends, it answers the receiving
system's requests from the .nsp file; when it saves, it asks the sending system for the
update like a receiving console would, and checks every file against its ID (each ID is the
start of the file's SHA-256).

Switch 2 updates use a newer file format whose metadata no PC can read. The sending console
lists the update's files from its own content database, so the server can still save them.
Saved Switch 2 updates are named "... [Switch 2].nsp" and get a .cnmt.xml listing their files.

The server only answers to its own room code. It slows down room-code guessing, limits how
many connections and transfers it accepts at once, and checks sizes and free disk space
before it saves anything.


Building
--------

Consoles: devkitPro with libnx (Switch 1) and libounce (Switch 2):

    make both        -> ShareBridge-switch1.nro, ShareBridge-switch2.nro

PC tests (Linux; a C compiler and Python 3; no console, no internet):

    make test

The tests run two stand-in consoles through the real server, with fake tunnels that expire,
reset or freeze connections, consoles that sleep, update files sent and saved (Switch 1 and
Switch 2 format, with and without prod.keys), and the security limits.


Credits
-------

Transfer protocol notes from the switch2-local-update technical write-up; IPC layout notes
from local-update-tool; the Switch 2 rule for games with a separate Switch 2 version from
match-version-unlocker. Built with libnx (Switch 1) and libounce (Switch 2). Far-away
connections through Pinggy. ShareBridge by Cristonimus.

If ShareBridge was useful to you, you can support it at https://ko-fi.com/A4G12CDTMO


License
-------

MIT. See LICENSE.
