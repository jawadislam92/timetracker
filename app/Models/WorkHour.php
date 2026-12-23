<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;

class WorkHour extends Model
{
    use HasFactory;

    protected $fillable = [
        'user_id',
        'date',
        'hours',
        'description',
        'work_type',
        'client_id',
        'tracker',
        'tracking_session_id',
        'source',
        'approval_status',
        'approved_by',
        'approved_at',
        'approval_note',
        'approval_requested_at',
    ];

    protected $casts = [
        'approved_at' => 'datetime',
        'approval_requested_at' => 'datetime',
    ];

    public const PENDING = 'pending';
    public const APPROVED = 'approved';
    public const REJECTED = 'rejected';

    /**
     * Hours that count in reports. While hour approvals are switched on, an
     * entry a lead sent back stops counting until the employee fixes it;
     * waiting entries still count (they are only marked). With approvals off,
     * or before the migration has run, everything counts as it always did.
     */
    public function scopeCountable($query)
    {
        if (\App\Support\HourApprovals::enabled()) {
            $query->where(fn ($q) => $q->whereNull($q->qualifyColumn('approval_status'))
                ->orWhere($q->qualifyColumn('approval_status'), '!=', self::REJECTED));
        }

        return $query;
    }

    public function scopePendingApproval($query)
    {
        return $query->where('approval_status', self::PENDING);
    }

    public function approver()
    {
        return $this->belongsTo(User::class, 'approved_by');
    }

    public function user()
    {
        return $this->belongsTo(User::class);
    }

    public function client()
    {
        return $this->belongsTo(Client::class, 'client_id');
    }

}
