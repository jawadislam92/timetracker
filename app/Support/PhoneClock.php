<?php

namespace App\Support;

use App\Models\MonitoringSetting;
use App\Models\User;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Schema;

/**
 * The "no clocking from phones" rule: clock in/out and breaks. The browser
 * names its own device, so "desktop site" mode gets past this (see ClockSource).
 */
class PhoneClock
{
    public const MESSAGE = 'Clocking in, clocking out and breaks are turned off on phones. Please use your computer.';

    /** False until the migration has run; the code is deployed before that. */
    public static function available(): bool
    {
        // The loaded row already shows whether the columns exist, so the usual
        // case costs no extra query. A row created just now lacks them.
        $row = MonitoringSetting::current()->getAttributes();

        return array_key_exists('phone_clock_allowed_users', $row)
            || Schema::hasColumn('monitoring_settings', 'phone_clock_allowed_users');
    }

    /** @return array{available: bool, blocked: bool, allowed_users: list<int>} */
    public static function settings(): array
    {
        $row = MonitoringSetting::current();

        return [
            'available' => self::available(),
            'blocked' => (bool) $row->phone_clock_blocked,
            'allowed_users' => array_map('intval', array_values((array) ($row->phone_clock_allowed_users ?? []))),
        ];
    }

    public static function blocks(User $user, Request $request): bool
    {
        if (ClockSource::fromUserAgent($request->userAgent()) !== 'mobile') {
            return false;
        }

        $row = MonitoringSetting::current();

        return (bool) $row->phone_clock_blocked
            && ! in_array($user->id, array_map('intval', (array) ($row->phone_clock_allowed_users ?? [])), true);
    }
}
