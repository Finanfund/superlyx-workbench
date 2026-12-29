// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#ifndef LIVE_EDITING_DIFF_H
#define LIVE_EDITING_DIFF_H

#include <algorithm>
#include <cstddef>
#include <vector>

namespace lyx::liveEditingDiff {

struct Span {
	std::size_t beforeBegin;
	std::size_t beforeEnd;
	std::size_t afterBegin;
	std::size_t afterEnd;
	bool exact = true;
};

// Trim common edges, then find the shortest insert/delete path through the
// remaining tokens. Limit both the path and equality work on very large edits.
template<class Equal>
std::vector<Span> changedSpans(std::size_t before, std::size_t after, Equal equal)
{
	std::size_t start = 0;
	while (start < before && start < after && equal(start, start))
		++start;
	while (before > start && after > start && equal(before - 1, after - 1)) {
		--before;
		--after;
	}
	if (before == start && after == start)
		return {};
	if (before == start || after == start)
		return {{start, before, start, after}};
	std::vector<Span> const whole{{start, before, start, after, false}};

	using Index = std::ptrdiff_t;
	Index const n = Index(before - start);
	Index const m = Index(after - start);
	Index constexpr limit = 384;
	if (n - m > limit || m - n > limit)
		return whole;
	Index const offset = limit + 1;
	std::vector<Index> furthest(2 * limit + 3, -1);
	furthest[offset + 1] = 0;
	std::vector<std::vector<Index>> trace;
	std::size_t budget = 2'000'000;
	auto insertion = [offset](std::vector<Index> const & frontier, Index d, Index k) {
		return k == -d || (k != d && frontier[offset + k - 1] < frontier[offset + k + 1]);
	};
	for (Index d = 0; d <= limit; ++d) {
		for (Index k = -d; k <= d; k += 2) {
			Index x = insertion(furthest, d, k) ? furthest[offset + k + 1]
			                                     : furthest[offset + k - 1] + 1;
			Index y = x - k;
			while (x < n && y < m) {
				if (!budget--)
					return whole;
				if (!equal(start + std::size_t(x), start + std::size_t(y)))
					break;
				++x;
				++y;
			}
			furthest[offset + k] = x;
			if (x != n || y != m)
				continue;

			std::vector<Span> reversed;
			for (Index step = d; step > 0; --step) {
				auto const & previous = trace[step - 1];
				Index const diagonal = x - y;
				bool const added = insertion(previous, step, diagonal);
				Index const prior = diagonal + (added ? 1 : -1);
				x = previous[offset + prior];
				y = x - prior;
				std::size_t const left = start + std::size_t(x);
				std::size_t const right = start + std::size_t(y);
				reversed.push_back({left, left + !added, right, right + added});
			}
			std::vector<Span> spans;
			for (auto it = reversed.rbegin(); it != reversed.rend(); ++it) {
				if (!spans.empty() && spans.back().beforeEnd == it->beforeBegin
				    && spans.back().afterEnd == it->afterBegin) {
					spans.back().beforeEnd = it->beforeEnd;
					spans.back().afterEnd = it->afterEnd;
				} else {
					spans.push_back(*it);
				}
			}
			return spans;
		}
		trace.push_back(furthest);
	}
	return whole;
}

} // namespace lyx::liveEditingDiff

#endif // LIVE_EDITING_DIFF_H

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
