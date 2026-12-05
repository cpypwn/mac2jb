<!-- mac2jb-update: {"build":552,"minimumBuild":406} -->

- fix Civilization VII semi-untethered failing at sd-verify with every file reported as the wrong size (#30). the trigger now checks the SD card against kaiHEN 20261201.1, the release mac2jb installs. reinstall the trigger from the setup window, copy kaiHEN 20261201.1's sdcard/ folder to the card's root and put its bootstrap.bin at /kaihen/bin/bootstrap.bin.
- update CivSwitchFS-kaiHEN to s8n's v6 (c493222) merged with Nerisma's CivSwitchFS (3d48243) for faster, more stable FS acquisition.
- the Civilization VII jailbreak now copies kaiHEN's whole sdcard/ folder, including the shared libraries, so the bundled homebrew loads. this fixes the known issue from 0.9.3.
- update OunceCake with misshexa66's changes: NSO titles, every program and data section, DLC updates and shared FS sessions.
- support Macs whose USB-C controller is named usb-drd without a number. automatic detection tries it after usb-drd0 to usb-drd3, and it can be chosen manually.
- the kaiHEN network jailbreak no longer needs the USB driver, and the USB power check is hidden when the driver isn't installed.

thanks @s8n and @ItsNerisma for CivSwitchFS-kaiHEN, @misshexa66 for the OunceCake updates and @lpzrulez and @cwsdp for reporting #30.
