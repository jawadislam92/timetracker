<?php

namespace App\Support;

use Illuminate\Database\Eloquent\Builder;

/**
 * Search that matches whole words from their start, not any substring.
 *
 * "Ester" finds "Ester" and "Esterhazy" but not "Yesterday", which a plain
 * LIKE %term% matched in nearly every daily report. Several words narrow the
 * result: each word must start a word somewhere in the row (in any column).
 * Portable LIKE only, so it behaves the same on MySQL and the SQLite tests.
 */
class WordSearch
{
    /** Characters that can sit right before a word in free text. */
    private const BEFORE = [' ', "\n", "\t", '(', '[', '*', '"', "'", '/', '-', '#', '@', ',', '.', ':', ';', '|'];

    private const MAX_TERMS = 6;

    /**
     * @param  array<int, string>  $columns  columns on the model's own table
     * @param  array<string, string>  $relations  relation => column, e.g. ['user' => 'name']
     */
    public static function apply(Builder $query, string $search, array $columns, array $relations = []): Builder
    {
        $terms = array_slice(array_values(array_unique(array_filter(
            preg_split('/\s+/u', mb_strtolower(trim($search))) ?: [],
            fn ($t) => $t !== '',
        ))), 0, self::MAX_TERMS);

        foreach ($terms as $term) {
            $query->where(function (Builder $q) use ($term, $columns, $relations) {
                foreach ($columns as $column) {
                    $q->orWhere(fn (Builder $c) => self::wordStarts($c, $column, $term));
                }
                foreach ($relations as $relation => $column) {
                    $q->orWhereHas($relation, fn (Builder $r) => self::wordStarts($r, $column, $term));
                }
            });
        }

        return $query;
    }

    private static function wordStarts(Builder $q, string $column, string $term): void
    {
        $escaped = str_replace(['!', '%', '_'], ['!!', '!%', '!_'], $term);
        $wrapped = $q->getQuery()->getGrammar()->wrap($q->qualifyColumn($column));

        $q->where(function (Builder $w) use ($wrapped, $escaped) {
            $w->whereRaw("LOWER({$wrapped}) LIKE ? ESCAPE '!'", [$escaped.'%']);
            foreach (self::BEFORE as $char) {
                $w->orWhereRaw("LOWER({$wrapped}) LIKE ? ESCAPE '!'", ['%'.$char.$escaped.'%']);
            }
        });
    }
}
