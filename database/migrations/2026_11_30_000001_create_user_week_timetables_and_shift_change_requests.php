<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    /**
     * Weekly timetables (a start time per weekday, dated so a new semester never
     * re-judges earlier days) and the requests employees send for a timetable or
     * a one-day change. Hours and grace stay the standing shift's: only the START
     * moves, so the expected clock-out moves with it.
     */
    public function up(): void
    {
        if (! Schema::hasTable('user_week_timetables')) {
            Schema::create('user_week_timetables', function (Blueprint $table) {
                $table->id();
                $table->foreignId('user_id')->constrained()->cascadeOnDelete();
                $table->date('effective_from');
                // {"mon":"14:00","tue":null,...}; null/missing = usual start.
                // An all-empty object ENDS the previous timetable from this date.
                $table->json('starts');
                $table->string('reason')->nullable();
                $table->foreignId('created_by')->nullable()->constrained('users')->nullOnDelete();
                $table->timestamps();

                $table->unique(['user_id', 'effective_from']);
            });
        }

        if (! Schema::hasTable('shift_change_requests')) {
            Schema::create('shift_change_requests', function (Blueprint $table) {
                $table->id();
                $table->foreignId('user_id')->constrained()->cascadeOnDelete();
                $table->string('type', 10); // day | week
                $table->date('date'); // the day (type=day) or effective_from (type=week)
                $table->time('shift_start_time')->nullable(); // type=day
                $table->json('starts')->nullable(); // type=week
                $table->string('reason', 500)->nullable();
                $table->string('status', 12)->default('pending'); // pending|approved|rejected|cancelled
                $table->foreignId('decided_by')->nullable()->constrained('users')->nullOnDelete();
                $table->timestamp('decided_at')->nullable();
                $table->string('decision_note', 500)->nullable();
                $table->timestamps();

                $table->index(['status', 'date']);
                $table->index(['user_id', 'status']);
            });
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('shift_change_requests');
        Schema::dropIfExists('user_week_timetables');
    }
};
