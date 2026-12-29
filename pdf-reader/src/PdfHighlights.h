#pragma once

#include "PdfAnnotations.h"

namespace pdfreader {

enum class PdfHighlightWriteResult { Unchanged, Written, Failed };

QList<PdfAnnotation> readPdfHighlights(const QString &path);
PdfHighlightWriteResult writePdfHighlights(const QString &source, const QString &staged,
                                          const QList<PdfAnnotation> &annotations, QString *error);

} // namespace pdfreader
