<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

/**
 * A weekly start-time pattern for one person, in force from effective_from
 * until the next row (see the migration). {@see User::effectiveShiftFor()}
 * applies it between the standing shift and a one-day override.
 */
class UserWeekTimetable extends Model
{
    /** ISO weekday (1 = Mon) → key used in `starts`. */
    public const DAYS = [1 => 'mon', 2 => 'tue', 3 => 'wed', 4 => 'thu', 5 => 'fri', 6 => 'sat', 7 => 'sun'];

    protected $fillable = ['user_id', 'effective_from', 'starts', 'reason', 'created_by'];

    protected $casts = [
        'effective_from' => 'date',
        'starts' => 'array',
    ];

    public function user()
    {
        return $this->belongsTo(User::class);
    }

    /** The start set for a weekday ('HH:MM'), or null = usual start. */
    public function startFor(int $isoWeekday): ?string
    {
        $v = ($this->starts ?? [])[self::DAYS[$isoWeekday]] ?? null;

        return is_string($v) && preg_match('/^\d{2}:\d{2}$/', $v) ? $v : null;
    }

    /** An all-blank timetable just ends the previous one. */
    public function isEmpty(): bool
    {
        return ! collect(self::DAYS)->keys()->contains(fn ($d) => $this->startFor($d) !== null);
    }

    /** Keep only valid HH:MM values for known days; blanks become null. */
    public static function normalizeStarts(?array $starts): array
    {
        $out = [];
        foreach (self::DAYS as $key) {
            $v = $starts[$key] ?? null;
            $out[$key] = is_string($v) && preg_match('/^([01]\d|2[0-3]):[0-5]\d$/', $v) ? $v : null;
        }

        return $out;
    }
}
