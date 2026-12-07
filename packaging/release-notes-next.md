<!-- mac2jb-update: {"build":553,"minimumBuild":406} -->

- fix the Civilization VII semi-untethered save backup failing before it starts (#31).
- add Nerisma's CivSwitchFS as a CivSwitch host option. choose it in developer options, then run it from there or with Jailbreak with CivSwitch. once it succeeds you can install kaiHEN from the same screen. s8n stays the default.
- add so1anum's ns2jb host as an option for the SmileBASIC kaiHEN jailbreak. choose it in developer options, then type and save its own bootstrap from first-time setup. kurumuz stays the default and still handles held RPC, save tools, homebrew and the mod loader.
- update Seedsow semi-untethered to 92c888e: kaiHEN files on the SD card are moved into place even when bootstrap.bin is elsewhere, cleanup still runs after errors or a stop, and the race stays under the save size limit.
- mac2jb now removes the offline runtime copies and empty files left in earlier session folders, finished update downloads and older backup apps. logs from the last 10 sessions are kept until you clear them (#33).

thanks Nerisma for CivSwitchFS, so1anum for the ns2jb host, rushinz for the Seedsow updates, @cwsdp for reporting #31 and @appleforever11 for reporting #33.
