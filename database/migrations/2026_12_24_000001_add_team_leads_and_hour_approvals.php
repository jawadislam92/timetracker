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

        if (! Schema::hasColumn('work_hours', 'approval_status')) {
            Schema::table('work_hours', function (Blueprint $table) {
                $table->string('approval_status', 12)->nullable()->after('source');
                $table->foreignId('approved_by')->nullable()->after('approval_status')->constrained('users')->nullOnDelete();
                $table->timestamp('approved_at')->nullable()->after('approved_by');
                $table->string('approval_note', 500)->nullable()->after('approved_at');
                $table->index(['approval_status', 'user_id']);
            });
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

        if (Schema::hasColumn('work_hours', 'approval_status')) {
            Schema::table('work_hours', function (Blueprint $table) {
                $table->dropIndex(['approval_status', 'user_id']);
                $table->dropConstrainedForeignId('approved_by');
                $table->dropColumn(['approval_status', 'approved_at', 'approval_note']);
            });
        }

        if (Schema::hasColumn('users', 'team_lead_id')) {
            Schema::table('users', function (Blueprint $table) {
                $table->dropConstrainedForeignId('team_lead_id');
            });
        }
    }
};
