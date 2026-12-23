<?php

namespace App\Support;

/** The seven kinds of work an entry can be, and which ones are billed to a client. */
class WorkTypes
{
    public const ALL = ['tracker', 'manual', 'fixed', 'outside_of_upwork', 'office_work', 'test_task', 'upwork_bidding'];

    public const BILLABLE = ['tracker', 'manual', 'outside_of_upwork', 'fixed'];

    public const LABELS = [
        'tracker' => 'Upwork tracker',
        'manual' => 'Upwork manual',
        'fixed' => 'Fixed price',
        'outside_of_upwork' => 'Outside Upwork',
        'office_work' => 'Office work',
        'test_task' => 'Test tasks',
        'upwork_bidding' => 'Bidding',
    ];
}
