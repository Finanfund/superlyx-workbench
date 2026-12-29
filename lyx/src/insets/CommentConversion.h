// -*- C++ -*-
// This file is part of LyX, the document processor. Licence: GPLv2 or later.
#ifndef LYX_COMMENTCONVERSION_H
#define LYX_COMMENTCONVERSION_H

namespace lyx {
class InsetNote;
/// Recover editable content from the literal percent lines emitted by tex2lyx.
void restoreCommentElements(InsetNote &);
}

#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
