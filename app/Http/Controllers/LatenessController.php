<?php

namespace App\Http\Controllers;

use App\Models\Designation;
use App\Models\User;
use App\Services\LatenessReport;
use Carbon\Carbon;
use Illuminate\Http\Request;

/**
 * Late arrivals for the Summary page: who came in late, how often, and by how
 * much. Loaded on demand (the hours dashboard stays fast) and exportable.
 */
class LatenessController extends Controller
{
    private const MAX_DAYS = 186;

    public function __construct(private LatenessReport $report) {}

    public function index(Request $request)
    {
        [$start, $end] = $this->range($request);

        return response()->json([
            'start' => $start->toDateString(),
            'end' => $end->toDateString(),
            'people' => $this->report->build($start, $end),
        ]);
    }

    public function export(Request $request)
    {
        [$start, $end] = $this->range($request);
        $ids = collect(explode(',', (string) $request->input('users')))->map(fn ($v) => (int) $v)->filter()->unique()->values()->all();
        $people = $this->report->build($start, $end, $ids ?: null);

        $designations = User::whereIn('id', array_column($people, 'id'))->pluck('designation', 'id');
        $departments = Designation::departmentMap();
        $dept = fn ($id) => $departments[mb_strtolower(trim((string) ($designations[$id] ?? '')))] ?? Designation::UNASSIGNED;

        usort($people, fn ($a, $b) => $b['late'] <=> $a['late'] ?: strcmp($a['name'], $b['name']));

        $summary = [['Employee', 'Department', 'Designation', 'Working days', 'Days attended', 'Attendance %', 'On time', 'Times late', 'Late %', 'Absent days', 'Leave days', 'Half days', 'Work from home', 'Sundays / holidays', 'Grace minutes', 'Average minutes late', 'Least minutes late', 'Most minutes late', 'Total minutes late']];
        $detail = [['Employee', 'Department', 'Date', 'Day', 'Shift start', 'Grace minutes', 'First clock in', 'Minutes late', 'Marked by hand']];

        foreach ($people as $p) {
            $mins = array_column($p['late_days'], 1);
            $summary[] = [
                $p['name'], $dept($p['id']), $designations[$p['id']] ?? '',
                $p['working'], $p['attended'],
                $p['working'] ? round($p['attended'] / $p['working'] * 100).'%' : '',
                $p['on_time'], $p['late'],
                $p['attended'] ? round($p['late'] / $p['attended'] * 100).'%' : '',
                $p['absent'], $p['leave'], $p['half_day'], $p['wfh'], $p['off'],
                $p['grace'],
                $mins ? round(array_sum($mins) / count($mins), 1) : '',
                $mins ? min($mins) : '',
                $mins ? max($mins) : '',
                $mins ? array_sum($mins) : '',
            ];
            foreach ($p['late_days'] as [$date, $minutes, $clockIn, $shiftStart, $manual, $grace]) {
                $detail[] = [$p['name'], $dept($p['id']), $date, Carbon::parse($date)->format('D'), $shiftStart ?? '', $grace, $clockIn ?? '', $minutes, $manual ? 'Yes' : ''];
            }
        }

        $filename = 'late-arrivals_'.$start->toDateString().'_to_'.$end->toDateString().'.csv';

        return response()->streamDownload(function () use ($start, $end, $summary, $detail) {
            $out = fopen('php://output', 'w');
            fwrite($out, "\xEF\xBB\xBF"); // Excel reads UTF-8 names correctly with a BOM
            fputcsv($out, ['Attendance and late arrivals', $start->toDateString().' to '.$end->toDateString(), 'Working days = attended + absent + leave (Sundays and holidays excluded). Late = clocked in after shift start + grace; minutes counted from shift start']);
            fputcsv($out, []);
            foreach ($summary as $row) {
                fputcsv($out, $row);
            }
            fputcsv($out, []);
            fputcsv($out, ['Every late day']);
            foreach ($detail as $row) {
                fputcsv($out, $row);
            }
            fclose($out);
        }, $filename, ['Content-Type' => 'text/csv; charset=UTF-8']);
    }

    /** @return array{0: Carbon, 1: Carbon} */
    private function range(Request $request): array
    {
        $request->validate([
            'start' => ['required', 'date_format:Y-m-d'],
            'end' => ['required', 'date_format:Y-m-d'],
        ]);
        $start = Carbon::createFromFormat('Y-m-d', $request->input('start'))->startOfDay();
        $end = Carbon::createFromFormat('Y-m-d', $request->input('end'))->startOfDay();
        if ($end->lt($start)) {
            [$start, $end] = [$end, $start];
        }
        if ($start->diffInDays($end) + 1 > self::MAX_DAYS) {
            $start = $end->copy()->subDays(self::MAX_DAYS - 1);
        }

        return [$start, $end];
    }
}
