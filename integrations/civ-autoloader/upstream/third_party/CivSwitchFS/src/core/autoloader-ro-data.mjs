// Firmware-specific data for the FS stage, loaded from firmware-config.json.
//
// Add a new entry for another firmware beside 23.0.1; the code reads the
// entry named by "current". Nothing is cached or configured on the SD card.

import firmwareConfig from "./firmware-config.json" with {type: "json"};

const selected = firmwareConfig.firmware[firmwareConfig.current];

if (!selected) {
    throw new Error("firmware config missing: " + firmwareConfig.current);
}

export const FIRMWARE_VERSION = firmwareConfig.current;
export const OPEN_SD_CARD_FILESYSTEM =
    Number(selected.openSdCardFilesystem);
export const CIV7_SDK_FROM_ROOT_VPTR =
    Number(selected.civ7SdkFromRootVptr);
export const CIV7_SM_SERVICE_OFFSET =
    Number(selected.civ7SmServiceOffset);
export const RO_TITLE = BigInt(selected.roTitle);
