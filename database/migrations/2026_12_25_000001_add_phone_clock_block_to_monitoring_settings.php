<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    // Each column is checked on its own so an interrupted run can be repeated.
    public function up(): void
    {
        if (! Schema::hasColumn('monitoring_settings', 'phone_clock_blocked')) {
            Schema::table('monitoring_settings', fn (Blueprint $table) => $table->boolean('phone_clock_blocked')->default(false));
        }
        if (! Schema::hasColumn('monitoring_settings', 'phone_clock_allowed_users')) {
            Schema::table('monitoring_settings', fn (Blueprint $table) => $table->json('phone_clock_allowed_users')->nullable());
        }
    }

    public function down(): void
    {
        foreach (['phone_clock_blocked', 'phone_clock_allowed_users'] as $column) {
            if (Schema::hasColumn('monitoring_settings', $column)) {
                Schema::table('monitoring_settings', fn (Blueprint $table) => $table->dropColumn($column));
            }
        }
    }
};
