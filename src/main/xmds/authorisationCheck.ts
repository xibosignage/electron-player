/*
 * Copyright (c) 2026 Xibo Signage Ltd
 *
 * Xibo - Digital Signage - https://xibosignage.com
 *
 * This file is part of Xibo.
 *
 * Xibo is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * any later version.
 *
 * Xibo is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with Xibo.  If not, see <http://www.gnu.org/licenses/>.
 */

/**
 * How often a display waiting for authorisation asks the CMS whether it has been authorised.
 * The same cadence the XMR client retries its connection at.
 */
export const AUTHORISATION_CHECK_INTERVAL_MS = 60_000;

/**
 * Re-registers a display while it waits for authorisation (#282).
 *
 * Until a display is authorised, RegisterDisplay sends no XMR key, so XMR rejects the player
 * and the CMS can't reach it. Authorising the display sends the player nothing either: it
 * only finds out at its next RegisterDisplay, which used to be the next collection, up to the
 * collection interval later. Collect Now did nothing until then.
 *
 * While the CMS reports the display as not authorised (status other than 0), this runs the
 * given check every minute. The first authorised reply gives the player its XMR key and runs
 * the rest of the collection, and the check stops. The collection interval is not touched.
 */
export class AuthorisationCheck {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly check: () => unknown,
    private readonly intervalMs: number = AUTHORISATION_CHECK_INTERVAL_MS,
  ) {}

  /** Starts or stops the check from the status RegisterDisplay returned. */
  update(displayStatus: number) {
    if (displayStatus === 0) {
      this.stop();
    } else if (this.timer === undefined) {
      console.debug('[AuthorisationCheck] Display is waiting for authorisation, checking every ' +
        (this.intervalMs / 1000) + ' seconds');
      this.timer = setInterval(() => this.check(), this.intervalMs);
    }
  }

  stop() {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  get isRunning() {
    return this.timer !== undefined;
  }
}
