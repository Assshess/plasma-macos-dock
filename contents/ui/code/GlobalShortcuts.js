/*
    SPDX-FileCopyrightText: 2026 Matt Anis
    SPDX-License-Identifier: GPL-2.0-or-later
*/

.pragma library

// KGlobalAccel exposes its registry over D-Bus. Upstream task managers register
// "Super + 1" … "Super + 9" from their C++ backend; this applet is pure QML,
// so the shortcuts are registered directly through the same D-Bus API.
const SERVICE = "org.kde.kglobalaccel";
const OBJECT_PATH = "/kglobalaccel";
const INTERFACE = "org.kde.KGlobalAccel";

const COMPONENT_UNIQUE = "macosdock";
const COMPONENT_FRIENDLY = "macOS Dock";
const COMPONENT_PATH = "/component/" + COMPONENT_UNIQUE;
const COMPONENT_INTERFACE = "org.kde.kglobalaccel.Component";

// Plasma's stock task manager registers the same "Super + 1" … "Super + 9"
// shortcuts under the "plasmashell" component. KGlobalAccel only triggers the
// active action with the oldest serial, which is usually the stock one, so the
// dock's own shortcut never fires. Disable the stock actions for this session
// (this does not change the saved shortcut configuration) and, as a fallback,
// also listen for their signals in case another task manager re-enables them.
const STOCK_COMPONENT_UNIQUE = "plasmashell";
const STOCK_COMPONENT_PATH = "/component/" + STOCK_COMPONENT_UNIQUE;
const STOCK_COMPONENT_FRIENDLY = "plasmashell";
const STOCK_ACTION_PREFIX = "activate task manager entry ";

const ACTION_PREFIX = "activate-task-";
const META_MODIFIER = 0x10000000; // Qt.MetaModifier
const KEY_1 = 0x31; // Qt.Key_1
const SET_PRESENT = 2; // KGlobalAccelD::SetPresent
const NO_AUTOLOADING = 4; // KGlobalAccelD::NoAutoloading
const IS_DEFAULT = 8; // KGlobalAccelD::IsDefault
const SET_PRESENT_NO_AUTOLOADING = SET_PRESENT | NO_AUTOLOADING;

const shortcutCount = 9;

// The id of the applet instance that listens for the shortcuts. All applets
// share one QQmlEngine, so this is shared between dock instances and avoids
// launching an app once per dock when several docks are present.
var ownerId = -1;

// Keys the stock actions had when the dock took them over. "setInactive" never
// writes kglobalshortcutsrc, but keeping a copy lets us restore the bindings
// even if the daemon temporarily loses the action.
var stockKeys = [];

// Bumped whenever the enabled state changes so a pending async reply from an
// earlier state cannot re-enable an action after the user disabled it.
var activeStateGeneration = 0;

function actionId(index, actionFriendly) {
    return [
        COMPONENT_UNIQUE,
        ACTION_PREFIX + String(index + 1),
        COMPONENT_FRIENDLY,
        actionFriendly,
    ];
}

function actionIndex(actionUnique) {
    const action = String(actionUnique);
    if (!action.startsWith(ACTION_PREFIX)) {
        return -1;
    }

    const number = Number(action.substring(ACTION_PREFIX.length));
    if (!Number.isInteger(number) || number < 1 || number > shortcutCount) {
        return -1;
    }

    return number - 1;
}

function stockActionIndex(actionUnique) {
    const action = String(actionUnique);
    if (!action.startsWith(STOCK_ACTION_PREFIX)) {
        return -1;
    }

    const number = Number(action.substring(STOCK_ACTION_PREFIX.length));
    if (!Number.isInteger(number) || number < 1 || number > shortcutCount) {
        return -1;
    }

    return number - 1;
}

function stockActionId(index) {
    const number = index + 1;
    return [
        STOCK_COMPONENT_UNIQUE,
        STOCK_ACTION_PREFIX + String(number),
        STOCK_COMPONENT_FRIENDLY,
        "Activate Task Manager Entry " + String(number),
    ];
}

function friendlyName(index, friendlyNames) {
    if (friendlyNames && friendlyNames[index]) {
        return String(friendlyNames[index]);
    }
    return "Activate Pinned App " + String(index + 1);
}

function call(bus, member, signature, arguments, onSuccess, onError) {
    bus.asyncCall({
        "service": SERVICE,
        "path": OBJECT_PATH,
        "iface": INTERFACE,
        "member": member,
        "signature": signature,
        "arguments": arguments,
    }, reply => {
        if (onSuccess) {
            onSuccess(reply);
        }
    }, error => {
        if (onError) {
            onError(error);
        }
    });
}

// The v1 "shortcut" method returns a flat list of combined key codes. The
// callback receives null when the call failed and an array (possibly empty)
// when it succeeded.
function readShortcut(bus, id, callback) {
    call(bus, "shortcut", "(as)", [id], reply => {
        if (!reply || !reply.isValid || reply.isError || reply.value === undefined) {
            callback(null);
            return;
        }

        const keys = [];
        const values = reply.value;
        for (let i = 0; i < values.length; ++i) {
            const entry = values[i];
            const key = typeof entry === "number" ? entry : entry.value;
            if (typeof key === "number" && key !== 0) {
                keys.push(key);
            }
        }
        callback(keys);
    }, () => callback(null));
}

function keySequence(index) {
    return META_MODIFIER | (KEY_1 + index);
}

// The "yourShortcutsChanged" signal uses the v2 a(ai) signature: a list of
// key sequences, each one a list of up to four key codes. QML hands the
// variant list over as a list-like Qt object whose elements are wrapped as
// { value: … }, so normalize it to text before extracting the first key.
// Dock actions only ever use one key sequence.
function keyCodesFromSequences(sequences) {
    if (!sequences) {
        return [];
    }

    const values = String(sequences).split(",");
    for (let i = 0; i < values.length; ++i) {
        const key = Number(values[i]);
        if (Number.isInteger(key) && key > 0) {
            return [key];
        }
    }
    return [];
}

function disableStockShortcut(bus, index) {
    call(bus, "setInactive", "(as)", [stockActionId(index)]);
}

function restoreStockShortcut(bus, index, generation) {
    readShortcut(bus, stockActionId(index), currentKeys => {
        if (generation !== activeStateGeneration) {
            return;
        }

        const fallback = stockKeys[index] || [];
        const keys = currentKeys !== null ? currentKeys : fallback;

        // SetPresent marks the stock action present again. NoAutoloading makes
        // sure the exact keys we saved are written back instead of whatever
        // the daemon currently has in memory.
        call(bus, "setShortcut", "(asaiu)", [stockActionId(index), keys, SET_PRESENT_NO_AUTOLOADING]);
    });
}

// Register one dock action. "doRegister" creates the action and the IsDefault
// call records Meta+1…9 as its reset value without touching the active keys.
// Existing daemon bindings always win so a KCM customization is never
// overwritten. A fresh action falls back to the keys saved in the applet
// configuration (which keeps customized bindings across shell restarts), or to
// Meta+1…9 when no keys have ever been saved.
function registerShortcut(bus, index, actionFriendly, generation, savedKeyCodes, onFinalKeys) {
    const id = actionId(index, actionFriendly);

    call(bus, "doRegister", "(as)", [id], () => {
        if (generation !== activeStateGeneration) {
            return;
        }

        call(bus, "setShortcut", "(asaiu)", [id, [keySequence(index)], IS_DEFAULT | NO_AUTOLOADING]);

        readShortcut(bus, id, currentKeys => {
            if (generation !== activeStateGeneration) {
                return;
            }

            if (currentKeys !== null && currentKeys.length > 0) {
                call(bus, "setShortcut", "(asaiu)", [id, currentKeys, SET_PRESENT]);
            } else if (savedKeyCodes !== null && savedKeyCodes !== undefined) {
                const savedKey = savedKeyCodes[index] || 0;
                call(bus, "setShortcut", "(asaiu)", [id, savedKey > 0 ? [savedKey] : [], SET_PRESENT_NO_AUTOLOADING]);
            } else {
                call(bus, "setShortcut", "(asaiu)", [id, [keySequence(index)], SET_PRESENT]);
            }

            if (onFinalKeys) {
                readShortcut(bus, id, onFinalKeys);
            }
        });
    });
}

function deactivateShortcuts(bus, generation, friendlyNames) {
    for (let i = 0; i < shortcutCount; ++i) {
        const id = actionId(i, friendlyName(i, friendlyNames));
        call(bus, "setInactive", "(as)", [id]);
    }

    for (let i = 0; i < shortcutCount; ++i) {
        restoreStockShortcut(bus, i, generation);
    }
}

function unregisterShortcuts(bus) {
    for (let i = 0; i < shortcutCount; ++i) {
        call(bus, "unregister", "(ss)", [COMPONENT_UNIQUE, ACTION_PREFIX + String(i + 1)]);
    }
}

function setShortcutsActive(bus, active, friendlyNames, savedKeyCodes, onKeyCodesChanged) {
    const generation = ++activeStateGeneration;

    if (active) {
        const finalKeyCodes = [];
        let pendingReports = shortcutCount;

        for (let i = 0; i < shortcutCount; ++i) {
            const reportFinalKeys = (function (index) {
                return function (keys) {
                    if (generation !== activeStateGeneration) {
                        return;
                    }

                    finalKeyCodes[index] = keys !== null && keys.length > 0 ? keys[0] : (keys === null ? null : 0);
                    if (--pendingReports === 0 && onKeyCodesChanged) {
                        onKeyCodesChanged(finalKeyCodes);
                    }
                };
            })(i);

            registerShortcut(bus, i, friendlyName(i, friendlyNames), generation, savedKeyCodes, reportFinalKeys);
        }

        // Remember the stock bindings before taking the keys over. Reads are
        // sent before the "setInactive" calls, and D-Bus preserves their
        // order, so we always capture the keys that were in use.
        for (let i = 0; i < shortcutCount; ++i) {
            readShortcut(bus, stockActionId(i), keys => {
                if (generation === activeStateGeneration && keys !== null) {
                    stockKeys[i] = keys;
                }
            });
            disableStockShortcut(bus, i);
        }
        return;
    }

    deactivateShortcuts(bus, generation, friendlyNames);
}

// Called on startup when the shortcuts are disabled. If the previous shell
// session crashed while the dock owned the shortcuts, the actions can still be
// registered and active. Deactivate them and give the stock actions back
// without deleting the dock's saved shortcut configuration.
function deactivateStaleIfRegistered(bus, friendlyNames) {
    call(bus, "getComponent", "(s)", [COMPONENT_UNIQUE], reply => {
        if (!reply || !reply.isValid || reply.isError) {
            return;
        }
        if (ownerId !== -1) {
            return;
        }

        const generation = ++activeStateGeneration;
        deactivateShortcuts(bus, generation, friendlyNames);
    }, () => {});
}

// Remove the dock's actions entirely. Called when the applet is destroyed;
// the daemon drops the matching configuration group once the actions are gone.
function teardown(bus, friendlyNames) {
    const generation = ++activeStateGeneration;
    deactivateShortcuts(bus, generation, friendlyNames);
    unregisterShortcuts(bus);
}
