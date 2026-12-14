/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import os from 'os';

const kSignalExitCodes: Partial<Record<NodeJS.Signals, number>> = {
  SIGINT: 128 + os.constants.signals.SIGINT,
  SIGTERM: 128 + os.constants.signals.SIGTERM,
  SIGHUP: 128 + os.constants.signals.SIGHUP,
};
const kSignals = Object.keys(kSignalExitCodes) as NodeJS.Signals[];

export class SignalWatcher {
  private _hadSignal: boolean = false;
  private _signalPromise: Promise<void>;
  private _signalHandler: () => void;
  constructor() {
    let signalCallback: () => void;
    this._signalPromise = new Promise<void>(f => signalCallback = f);
    this._signalHandler = () => {
      FixedNodeSignalHandler.off(this._signalHandler);
      this._hadSignal = true;
      signalCallback();
    };
    FixedNodeSignalHandler.on(this._signalHandler);
  }

  promise(): Promise<void> {
    return this._signalPromise;
  }

  hadSignal(): boolean {
    return this._hadSignal;
  }

  disarm() {
    FixedNodeSignalHandler.off(this._signalHandler);
  }
}

export function lastInterruptSignal(): NodeJS.Signals | undefined {
  return FixedNodeSignalHandler.lastSignal();
}

export function interruptExitCode(): number {
  const signal = FixedNodeSignalHandler.lastSignal();
  return (signal && kSignalExitCodes[signal]) ?? 130;
}

// NPM/NPX will send us duplicate SIGINT signals, so we need to ignore them.
class FixedNodeSignalHandler {
  private static _handlers: (() => void)[] = [];
  private static _ignoreNextSignals = false;
  private static _handlerInstalled = false;
  private static _stdioHandlerInstalled = false;
  private static _lastSignal: NodeJS.Signals | undefined;

  static _onStdoutError = (err: NodeJS.ErrnoException) => {
    // eslint-disable-next-line no-restricted-properties
    this._onStdioError(process.stdout, err);
  };

  static _onStderrError = (err: NodeJS.ErrnoException) => {
    // eslint-disable-next-line no-restricted-properties
    this._onStdioError(process.stderr, err);
  };

  static _onStdioError(stream: NodeJS.WriteStream, err: NodeJS.ErrnoException) {
    // EIO happens when the controlling terminal closes (possibly slightly before SIGHUP arrives);
    // EPIPE happens if stdio pipes are closed while signal-triggered teardown is running.
    if (err.code === 'EIO' || (this._lastSignal && err.code === 'EPIPE'))
      return;
    if (stream.listenerCount('error') === 1)
      throw err;
  }

  static _dispatch = (signal: NodeJS.Signals) => {
    if (this._ignoreNextSignals)
      return;

    this._ignoreNextSignals = true;
    this._lastSignal = signal;
    setTimeout(() => {
      this._ignoreNextSignals = false;
      // Once no watcher is armed, remove the listener so a subsequent signal kills the
      // process via the default signal handler (for example if reporter cleanup hangs).
      // While a teardown watcher is armed, a subsequent signal after the 1000ms debounce
      // instead triggers that watcher to abort teardown.
      //
      // When running through NPM we might get multiple SIGINT signals
      // for a single Ctrl+C - this is an NPM bug present since NPM v6+.
      // https://github.com/npm/cli/issues/1591
      // https://github.com/npm/cli/issues/2124
      // https://github.com/npm/cli/issues/5021
      //
      // Therefore, clearing the debounce or removing the listener too soon would abort
      // teardown or kill the process via the default handler without printing the results.
      // We work around this by giving NPM 1000ms to send us duplicate signals.
      // The side effect is that a slow shutdown or hung cleanup requires sending the
      // signal again after at least a second.
      if (!this._handlers.length)
        this._uninstall();
    }, 1000);
    for (const handler of this._handlers)
      handler();
  };

  static lastSignal(): NodeJS.Signals | undefined {
    return this._lastSignal;
  }

  static _install() {
    if (!this._handlerInstalled) {
      this._handlerInstalled = true;
      // Install stdio error handlers before a PTY hangup can occur: lazy tty.WriteStream
      // initialization after PTY master close can hang on macOS, and an in-flight write
      // can hit EIO slightly before SIGHUP is delivered.
      if (!this._stdioHandlerInstalled) {
        this._stdioHandlerInstalled = true;
        // eslint-disable-next-line no-restricted-properties
        process.stdout.on('error', this._onStdoutError);
        // eslint-disable-next-line no-restricted-properties
        process.stderr.on('error', this._onStderrError);
      }
      for (const signal of kSignals)
        process.on(signal, this._dispatch);
    }
  }

  static _uninstall() {
    if (this._handlerInstalled) {
      this._handlerInstalled = false;
      for (const signal of kSignals)
        process.off(signal, this._dispatch);
      // Once a signal has been received, keep broken-stdio errors suppressed through
      // reporter.onEnd/onExit and final stdout/stderr flush.
      if (this._stdioHandlerInstalled && !this._lastSignal) {
        this._stdioHandlerInstalled = false;
        // eslint-disable-next-line no-restricted-properties
        process.stdout.off('error', this._onStdoutError);
        // eslint-disable-next-line no-restricted-properties
        process.stderr.off('error', this._onStderrError);
      }
    }
  }

  static on(handler: () => void) {
    this._handlers.push(handler);
    if (this._handlers.length === 1)
      this._install();
  }

  static off(handler: () => void) {
    this._handlers = this._handlers.filter(h => h !== handler);
    if (!this._ignoreNextSignals && !this._handlers.length)
      this._uninstall();
  }
}
