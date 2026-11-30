<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

/**
 * An employee's request for a one-day start change (type=day) or a new weekly
 * timetable (type=week). Nothing changes until an approver with
 * shift.manage_all approves it; {@see \App\Services\ShiftChangeService} applies it.
 */
class ShiftChangeRequest extends Model
{
    public const PENDING = 'pending';
    public const APPROVED = 'approved';
    public const REJECTED = 'rejected';
    public const CANCELLED = 'cancelled';

    protected $fillable = [
        'user_id', 'type', 'date', 'shift_start_time', 'starts', 'reason',
        'status', 'decided_by', 'decided_at', 'decision_note',
    ];

    protected $casts = [
        'date' => 'date',
        'starts' => 'array',
        'decided_at' => 'datetime',
    ];

    public function user()
    {
        return $this->belongsTo(User::class);
    }

    public function decider()
    {
        return $this->belongsTo(User::class, 'decided_by');
    }

    public function scopePending($q)
    {
        return $q->where('status', self::PENDING);
    }
}
