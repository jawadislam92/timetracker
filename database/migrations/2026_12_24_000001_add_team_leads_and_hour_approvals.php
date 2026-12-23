<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    /**
     * Team leads and hour approvals.
     *
     * - users.team_lead_id: who approves this person's hours. One lead each;
     *   a lead can have a lead of their own.
     * - work_hours.approval_*: null = no approval needed (every entry from
     *   before this feature, and kinds of hours the settings leave out);
     *   pending / approved / rejected otherwise.
     * - monitoring_settings: the on/off switch and which kinds of hours need
     *   approval, so the rule can be changed from Settings without a code change.
     */
    public function up(): void
    {
        if (! Schema::hasColumn('users', 'team_lead_id')) {
            Schema::table('users', function (Blueprint $table) {
                $table->foreignId('team_lead_id')->nullable()->after('shift_id')->constrained('users')->nullOnDelete();
            });
        }

        // Each column on its own, so running migrate again after an
        // interrupted run finishes the job instead of failing.
        $add = [
            'approval_status' => fn (Blueprint $t) => $t->string('approval_status', 12)->nullable()->after('source'),
            'approved_by' => fn (Blueprint $t) => $t->foreignId('approved_by')->nullable()->after('approval_status')->constrained('users')->nullOnDelete(),
            'approved_at' => fn (Blueprint $t) => $t->timestamp('approved_at')->nullable()->after('approved_by'),
            'approval_note' => fn (Blueprint $t) => $t->string('approval_note', 500)->nullable()->after('approved_at'),
            // When it started waiting: reminders and hand-over to HR count from here.
            'approval_requested_at' => fn (Blueprint $t) => $t->timestamp('approval_requested_at')->nullable()->after('approval_note'),
        ];
        foreach ($add as $column => $define) {
            if (! Schema::hasColumn('work_hours', $column)) {
                Schema::table('work_hours', $define);
            }
        }
        if (! collect(Schema::getIndexes('work_hours'))->contains(fn ($i) => $i['name'] === 'work_hours_approval_status_user_id_index')) {
            Schema::table('work_hours', fn (Blueprint $t) => $t->index(['approval_status', 'user_id']));
        }

        Schema::table('monitoring_settings', function (Blueprint $table) {
            if (! Schema::hasColumn('monitoring_settings', 'hour_approvals_enabled')) {
                $table->boolean('hour_approvals_enabled')->default(false);
            }
            if (! Schema::hasColumn('monitoring_settings', 'hour_approval_types')) {
                $table->json('hour_approval_types')->nullable();
            }
            if (! Schema::hasColumn('monitoring_settings', 'hour_approval_skip_tracker')) {
                $table->boolean('hour_approval_skip_tracker')->default(true);
            }
            if (! Schema::hasColumn('monitoring_settings', 'hour_approval_remind_days')) {
                $table->unsignedTinyInteger('hour_approval_remind_days')->default(2);
            }
            if (! Schema::hasColumn('monitoring_settings', 'hour_approval_escalate_days')) {
                $table->unsignedTinyInteger('hour_approval_escalate_days')->default(4);
            }
        });
    }

    public function down(): void
    {
        Schema::table('monitoring_settings', function (Blueprint $table) {
            foreach (['hour_approvals_enabled', 'hour_approval_types', 'hour_approval_skip_tracker', 'hour_approval_remind_days', 'hour_approval_escalate_days'] as $col) {
                if (Schema::hasColumn('monitoring_settings', $col)) {
                    $table->dropColumn($col);
                }
            }
        });

        // Each piece is dropped only if it is there, so a half-finished run
        // (MySQL can't roll back schema changes) can always be undone.
        if (collect(Schema::getIndexes('work_hours'))->contains(fn ($i) => $i['name'] === 'work_hours_approval_status_user_id_index')) {
            Schema::table('work_hours', fn (Blueprint $table) => $table->dropIndex(['approval_status', 'user_id']));
        }
        if (Schema::hasColumn('work_hours', 'approved_by')) {
            Schema::table('work_hours', fn (Blueprint $table) => $table->dropConstrainedForeignId('approved_by'));
        }
        $left = array_values(array_filter(['approval_status', 'approved_at', 'approval_note', 'approval_requested_at'], fn ($c) => Schema::hasColumn('work_hours', $c)));
        if ($left) {
            Schema::table('work_hours', fn (Blueprint $table) => $table->dropColumn($left));
        }

        if (Schema::hasColumn('users', 'team_lead_id')) {
            Schema::table('users', function (Blueprint $table) {
                $table->dropConstrainedForeignId('team_lead_id');
            });
        }
    }
};
