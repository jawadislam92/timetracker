<?php

namespace Tests\Feature;

use App\Models\Client;
use App\Models\User;
use App\Models\WorkHour;
use Carbon\Carbon;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Inertia\Testing\AssertableInertia as Assert;
use Tests\TestCase;

/**
 * The Work Hours Report / Work Diary search matches words from their start,
 * so a name like "Ester" doesn't pull in every report that says "Yesterday".
 */
class WorkHourSearchTest extends TestCase
{
    use RefreshDatabase;

    private User $admin;

    private User $moaz;

    private array $ids = [];

    protected function setUp(): void
    {
        parent::setUp();
        $this->travelTo(Carbon::parse('2026-12-06 12:00:00', 'Asia/Karachi'));
        $this->admin = User::factory()->create(['role' => 'super_admin']);

        $ester = Client::create(['name' => 'Ester Bloom']);
        $wayne = Client::create(['name' => 'Wayne Enterprises']);
        $dina = User::factory()->create(['name' => 'Dina Esterhazy']);
        $moaz = $this->moaz = User::factory()->create(['name' => 'Moazam Ali']);

        $this->ids = [
            'client' => $this->log($moaz, 'Checked pending invites', $ester->id),
            'user' => $this->log($dina, 'Poster set', null),
            'desc' => $this->log($moaz, 'Call with (Ester) about the brief', null),
            'yesterday' => $this->log($moaz, "Today's Report: 1. Checked Yesterday Pending invites", null),
            'enterprise' => $this->log($moaz, 'Monthly invoice', $wayne->id),
            'percent' => $this->log($moaz, 'Raised CTR 50% on ads', null),
        ];
    }

    private function log(User $u, string $desc, ?int $client): int
    {
        return WorkHour::create(['user_id' => $u->id, 'date' => '2026-12-01', 'work_type' => 'office_work', 'hours' => 1, 'client_id' => $client, 'description' => $desc, 'source' => 'manual'])->id;
    }

    private function idsFor(string $route, string $search, ?User $as = null): array
    {
        $ids = [];
        $this->actingAs($as ?? $this->admin)->get(route($route, ['search' => $search]))
            ->assertOk()
            ->assertInertia(function (Assert $page) use (&$ids) {
                $ids = collect($page->toArray()['props']['workHours']['data'])->pluck('id')->sort()->values()->all();
            });

        return $ids;
    }

    public function test_a_name_does_not_match_inside_other_words(): void
    {
        $expected = collect([$this->ids['client'], $this->ids['user'], $this->ids['desc']])->sort()->values()->all();

        $this->assertSame($expected, $this->idsFor('work-hours.report', 'Ester'));
        // The Work Diary lists only the viewer's own entries.
        $own = collect([$this->ids['client'], $this->ids['desc']])->sort()->values()->all();
        $this->assertSame($own, $this->idsFor('work-hours.index', 'ester', $this->moaz));
    }

    public function test_every_word_must_match_and_wildcards_are_literal(): void
    {
        $this->assertSame([$this->ids['client']], $this->idsFor('work-hours.report', 'ester invites'));
        $this->assertSame([$this->ids['enterprise']], $this->idsFor('work-hours.report', 'wayne'));
        $this->assertSame([$this->ids['yesterday']], $this->idsFor('work-hours.report', 'yesterday'));
        $this->assertSame([], $this->idsFor('work-hours.report', '%'));
        $this->assertSame([$this->ids['percent']], $this->idsFor('work-hours.report', '50%'));
    }
}
