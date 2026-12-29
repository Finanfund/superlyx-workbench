// -*- C++ -*-
/**
 * \file GuiInputMethodText.h
 * This file is part of LyX, the document processor.
 * Licence details can be found in the file COPYING.
 */

#ifndef GUIINPUTMETHODTEXT_H
#define GUIINPUTMETHODTEXT_H

#include <QString>
#include <QtGlobal>
#include <algorithm>
#include <vector>

namespace lyx {
namespace frontend {

/// All positions refer to the same UTF-16 text supplied to Qt, not LyX slots.
struct InputMethodTextContext {
	QString surrounding;
	QString before;
	QString after;
	int cursor = 0;
	int anchor = 0;

	bool operator==(InputMethodTextContext const & other) const
	{
		return surrounding == other.surrounding && before == other.before
			&& after == other.after && cursor == other.cursor
			&& anchor == other.anchor;
	}

	QString selection() const
	{
		return surrounding.mid(qMin(cursor, anchor), qAbs(cursor - anchor));
	}
};


/// plainText(begin, end) returns a paragraph range with non-text insets omitted.
/// Convert each range separately: insets occupy LyX slots but no plain-text
/// characters, and a non-BMP character occupies one LyX slot but two Qt units.
template <typename PlainTextRange>
InputMethodTextContext inputMethodTextContext(int size, int cursor, int anchor,
	PlainTextRange plainText)
{
	size = qMax(0, size);
	cursor = qBound(0, cursor, size);
	anchor = qBound(0, anchor, size);
	InputMethodTextContext result;
	result.before = plainText(0, cursor);
	result.after = plainText(cursor, size);
	result.surrounding = result.before + result.after;
	result.cursor = static_cast<int>(result.before.size());
	result.anchor = qBound(0, static_cast<int>(plainText(0, anchor).size()),
		static_cast<int>(result.surrounding.size()));
	return result;
}


/// LyX positions corresponding to a selection in the projected Qt text.
struct InputMethodTextSelection {
	int anchor;
	int cursor;
	bool contains_omitted;
};


/// Map UTF-16 offsets back to paragraph boundaries. Omitted insets can make
/// several boundaries equivalent; retain the nearest existing cursor/anchor.
/// A selection that bisects a supplementary character includes it whole.
template <typename PlainTextRange>
InputMethodTextSelection inputMethodTextSelection(int size, int start, int length,
	int cursor, int anchor, PlainTextRange plainText)
{
	size = qMax(0, size);
	std::vector<qint64> offsets;
	offsets.reserve(static_cast<std::size_t>(size) + 1);
	offsets.push_back(0);
	for (int pos = 0; pos < size; ++pos)
		offsets.push_back(offsets.back() + plainText(pos, pos + 1).size());
	qint64 const first = qBound(qint64(0), qint64(start), offsets.back());
	// Promote before adding: input methods can supply out-of-range positions.
	qint64 const last = qBound(qint64(0), qint64(start) + length, offsets.back());
	auto position = [&offsets](qint64 offset, int preferred, bool round_up) {
		auto boundary = std::lower_bound(offsets.begin(), offsets.end(), offset);
		if (*boundary != offset && !round_up)
			--boundary;
		auto const range = std::equal_range(offsets.begin(), offsets.end(), *boundary);
		return qBound(static_cast<int>(range.first - offsets.begin()), preferred,
			static_cast<int>(range.second - offsets.begin() - 1));
	};
	if (first == last) {
		// A collapsed selection must not accidentally select an invisible inset.
		int const pos = position(first, cursor, false);
		return {pos, pos, false};
	}
	int const mapped_anchor = position(first, anchor, first > last);
	int const mapped_cursor = position(last, cursor, first < last);
	auto const begin = offsets.begin() + qMin(mapped_anchor, mapped_cursor);
	auto const end = offsets.begin() + qMax(mapped_anchor, mapped_cursor) + 1;
	// Replacing projected plain text must not delete an image or other object
	// the input method was never shown. Keep ordinary text selections usable.
	bool const contains_omitted = std::adjacent_find(begin, end) != end;
	return {mapped_anchor, mapped_cursor, contains_omitted};
}

} // namespace frontend
} // namespace lyx

#endif // GUIINPUTMETHODTEXT_H

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
