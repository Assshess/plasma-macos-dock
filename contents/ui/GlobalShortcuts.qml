/*
    SPDX-FileCopyrightText: 2026 Matt Anis
    SPDX-License-Identifier: GPL-2.0-or-later
*/

import QtQuick

import org.kde.plasma.plasmoid
import org.kde.plasma.workspace.dbus as DBus

import "code/GlobalShortcuts.js" as GlobalShortcuts

// Registers "Super + 1" … "Super + 9" with KGlobalAccel and forwards presses to
// the task at the matching position. Only one dock instance reacts at a time so
// that pressing a shortcut does not activate the same app in every dock.
QtObject {
    id: root

    required property var tasksRoot
    required property int appletId

    property bool initialized: false
    property bool ownsShortcuts: false
    readonly property bool shortcutsEnabled: Plasmoid.configuration.shortcutsEnabled === true

    readonly property var actionFriendlyNames: {
        const names = [];
        for (let i = 0; i < GlobalShortcuts.shortcutCount; ++i) {
            names.push(i18nc("@action", "Activate Pinned App %1", i + 1));
        }
        return names;
    }

    // Nine key codes persisted in the applet configuration, or null when the
    // user has never customized the shortcuts. A zero entry means the key was
    // explicitly cleared. Teardown unregisters the KGlobalAccel actions, so
    // this is what keeps customized bindings across plasmashell restarts.
    readonly property var savedShortcutKeyCodes: {
        const stored = Plasmoid.configuration.shortcutsKeyCodes;
        if (!stored || stored.length !== GlobalShortcuts.shortcutCount) {
            return null;
        }

        const codes = [];
        for (let i = 0; i < GlobalShortcuts.shortcutCount; ++i) {
            const code = Number(stored[i]);
            codes.push(Number.isInteger(code) && code > 0 ? code : 0);
        }
        return codes;
    }

    function saveShortcutKeyCodes(codes): void {
        if (!codes || codes.length !== GlobalShortcuts.shortcutCount) {
            return;
        }

        const serialized = [];
        for (let i = 0; i < codes.length; ++i) {
            if (codes[i] === null || codes[i] === undefined) {
                return;
            }
            serialized.push(codes[i] > 0 ? String(codes[i]) : "");
        }

        const current = Plasmoid.configuration.shortcutsKeyCodes;
        if (current && current.length === serialized.length) {
            let unchanged = true;
            for (let i = 0; i < serialized.length; ++i) {
                if (String(current[i]) !== serialized[i]) {
                    unchanged = false;
                    break;
                }
            }
            if (unchanged) {
                return;
            }
        }

        Plasmoid.configuration.shortcutsKeyCodes = serialized;
    }

    function saveShortcutKey(index: int, keys: var): void {
        const codes = root.savedShortcutKeyCodes !== null
            ? root.savedShortcutKeyCodes.slice()
            : Array.from({ length: GlobalShortcuts.shortcutCount }, (_, i) => GlobalShortcuts.keySequence(i));

        codes[index] = keys && keys.length > 0 ? keys[0] : 0;
        root.saveShortcutKeyCodes(codes);
    }

    function activateShortcuts(): void {
        GlobalShortcuts.setShortcutsActive(DBus.SessionBus, true, root.actionFriendlyNames, root.savedShortcutKeyCodes, root.saveShortcutKeyCodes);
    }

    function deactivateShortcuts(): void {
        GlobalShortcuts.setShortcutsActive(DBus.SessionBus, false, actionFriendlyNames);
    }

    function claimOwnership(): void {
        if (!root.shortcutsEnabled || root.ownsShortcuts) {
            return;
        }

        if (GlobalShortcuts.ownerId !== -1 && GlobalShortcuts.ownerId !== root.appletId) {
            root.ownsShortcuts = false;
            return;
        }

        GlobalShortcuts.ownerId = root.appletId;
        root.ownsShortcuts = true;
        root.activateShortcuts();
    }

    function releaseOwnership(): void {
        if (root.ownsShortcuts) {
            root.deactivateShortcuts();
            root.ownsShortcuts = false;
        }

        if (GlobalShortcuts.ownerId === root.appletId) {
            GlobalShortcuts.ownerId = -1;
        }
    }

    onShortcutsEnabledChanged: {
        if (!root.initialized) {
            return;
        }

        if (root.shortcutsEnabled) {
            root.claimOwnership();
        } else {
            root.releaseOwnership();
        }
    }

    Component.onCompleted: {
        root.initialized = true;

        if (root.shortcutsEnabled) {
            root.claimOwnership();
        } else {
            // The previous shell session may have left the dock actions
            // registered and active. Give the stock shortcuts back.
            GlobalShortcuts.deactivateStaleIfRegistered(DBus.SessionBus, root.actionFriendlyNames);
        }
    }

    Component.onDestruction: {
        const owner = GlobalShortcuts.ownerId;

        if (owner === root.appletId) {
            GlobalShortcuts.ownerId = -1;
            GlobalShortcuts.teardown(DBus.SessionBus, root.actionFriendlyNames);
        } else if (owner === -1) {
            // This dock was disabled (or never claimed ownership), but its
            // actions may still be registered from an earlier session.
            GlobalShortcuts.teardown(DBus.SessionBus, root.actionFriendlyNames);
        }
    }

    // Take over if the dock that owned the shortcuts was removed.
    property Timer ownershipTimer: Timer {
        interval: 2000
        repeat: true
        running: root.initialized && root.shortcutsEnabled && !root.ownsShortcuts
        onTriggered: root.claimOwnership()
    }

    // KGlobalAccel announces bindings changed through the shortcut editor with
    // this signal. Persist the new keys immediately so they survive the
    // teardown that happens when plasmashell restarts.
    property DBus.SignalWatcher shortcutChangedWatcher: DBus.SignalWatcher {
        enabled: root.initialized && root.ownsShortcuts
        busType: DBus.BusType.Session
        service: GlobalShortcuts.SERVICE
        path: GlobalShortcuts.OBJECT_PATH
        iface: GlobalShortcuts.INTERFACE

        function dbusyourShortcutsChanged(actionId, newKeys) {
            if (!root.ownsShortcuts || !actionId || actionId.length < 2) {
                return;
            }

            const index = GlobalShortcuts.actionIndex(actionId[1]);
            if (index === -1) {
                return;
            }

            root.saveShortcutKey(index, GlobalShortcuts.keyCodesFromSequences(newKeys));
        }
    }

    property DBus.SignalWatcher shortcutWatcher: DBus.SignalWatcher {
        enabled: root.ownsShortcuts && root.shortcutsEnabled
        busType: DBus.BusType.Session
        service: GlobalShortcuts.SERVICE
        path: GlobalShortcuts.COMPONENT_PATH
        iface: GlobalShortcuts.COMPONENT_INTERFACE

        function dbusglobalShortcutPressed(componentUnique, actionUnique, timestamp) {
            const index = GlobalShortcuts.actionIndex(actionUnique);
            if (index !== -1) {
                root.tasksRoot.activateTaskAtIndex(index);
            }
        }

        function dbusglobalShortcutReleased(componentUnique, actionUnique, timestamp) {}
    }

    // The stock task manager actions are disabled at registration time, but
    // if another task manager re-enables them, KGlobalAccel may route the key
    // to them instead of to our actions.
    property DBus.SignalWatcher stockShortcutWatcher: DBus.SignalWatcher {
        enabled: root.ownsShortcuts && root.shortcutsEnabled
        busType: DBus.BusType.Session
        service: GlobalShortcuts.SERVICE
        path: GlobalShortcuts.STOCK_COMPONENT_PATH
        iface: GlobalShortcuts.COMPONENT_INTERFACE

        function dbusglobalShortcutPressed(componentUnique, actionUnique, timestamp) {
            const index = GlobalShortcuts.stockActionIndex(actionUnique);
            if (index !== -1) {
                root.tasksRoot.activateTaskAtIndex(index);
            }
        }

        function dbusglobalShortcutReleased(componentUnique, actionUnique, timestamp) {}
    }
}
