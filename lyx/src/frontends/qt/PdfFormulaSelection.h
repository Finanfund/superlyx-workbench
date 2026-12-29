#pragma once

#include <QList>
#include <QRectF>
#include <QString>

#include <optional>
#include <vector>

class QPdfDocument;
class QPdfSelection;

namespace pdfreader {

struct PdfFormula {
    int first = 0;
    int last = 0;
    QRectF bounds;
    QRectF firstGlyphs;
    QRectF lastGlyphs;
};

// Run one candidate per step so visible raster work can take priority.
class PdfFormulaAnalysis
{
public:
    explicit PdfFormulaAnalysis(int page) : page_(page) {}
    bool step(QPdfDocument &document);
    const QList<PdfFormula> &result() const { return formulas_; }
    static std::optional<PdfFormula> around(QPdfDocument &document, int page,
                                          const QPdfSelection &text, int index, QPointF point);

private:
    struct Candidate {
        int first;
        int last;
        int labelStart = 0;
        int labelLength = 0;
        bool strong = false;
    };

    static std::vector<Candidate> findCandidates(const QString &text);
    static std::optional<PdfFormula> validate(QPdfDocument &document, int page, const Candidate &candidate);

    int page_;
    bool initialized_ = false;
    std::vector<Candidate> candidates_;
    std::size_t next_ = 0;
    QList<PdfFormula> formulas_;
};

} // namespace pdfreader

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
