#include <QtGlobal>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include "PdfFormulaSelection.h"

#include <QPdfDocument>
#include <QRegularExpression>

#include <algorithm>

namespace pdfreader {
namespace {

struct TextLine {
    int start;
    int end;
    QStringView text;
};

bool relation(QChar character)
{
    // Some untagged TeX/APS PDFs expose the relation glyph in a legacy slot.
    static const QString operators = QStringLiteral("=<>≤≥≠≡≈≃∼∝¼");
    return operators.contains(character);
}

bool greek(QChar character)
{
    return character.script() == QChar::Script_Greek || character == u'µ' || character == u'∆';
}

bool operatorGlyph(QChar character)
{
    static const QString operators = QStringLiteral("+-−±∓×÷∗*/·∫∑∏√∂∞^_");
    return relation(character) || operators.contains(character);
}

bool isFormulaWord(QStringView word)
{
    static const QStringList names = {QStringLiteral("sin"), QStringLiteral("cos"), QStringLiteral("tan"),
        QStringLiteral("exp"), QStringLiteral("log"), QStringLiteral("lim"), QStringLiteral("det"),
        QStringLiteral("min"), QStringLiteral("max"), QStringLiteral("ker"), QStringLiteral("if"),
        QStringLiteral("otherwise"), QStringLiteral("for")};
    return word.size() < 3 || std::ranges::any_of(word, greek)
        || (word.size() <= 8 && (word.contains(u'ð') || word.contains(u'Þ')))
        || std::ranges::any_of(names, [word](const QString &name) { return name == word; });
}

bool isDisplayFragment(QStringView line)
{
    if (line.isEmpty() || line.size() > 110)
        return false;
    static const QRegularExpression words(QStringLiteral("[\\p{L}]+"));
    static const QRegularExpression script(QStringLiteral("^[A-Z][a-z]{2,8}\\s*[.,]?$"));
    auto matches = words.globalMatchView(line);
    while (matches.hasNext()) {
        const auto match = matches.next();
        const auto word = match.capturedView();
        const bool function = word.size() <= 9 && match.capturedEnd() < line.size()
            && line[match.capturedEnd()] == u'(';
        if (!isFormulaWord(word) && !function && !script.matchView(line).hasMatch()
            && (word != line || word.size() > 10))
            return false;
    }
    return true;
}

QList<TextLine> splitTextLines(QStringView text)
{
    QList<TextLine> lines;
    int start = 0;
    while (start < text.size()) {
        const qsizetype separator = text.indexOf(u'\n', start);
        const int end = separator == -1 ? int(text.size()) : int(separator);
        const auto raw = text.sliced(start, end - start);
        const auto trimmed = raw.trimmed();
        if (!trimmed.isEmpty()) {
            const int first = int(trimmed.data() - text.data());
            lines.append({first, first + int(trimmed.size()), trimmed});
        }
        start = end + 1;
    }
    return lines;
}

bool isShortProse(QStringView word)
{
    static const QStringList words = {QStringLiteral("an"), QStringLiteral("as"), QStringLiteral("at"),
        QStringLiteral("be"), QStringLiteral("by"), QStringLiteral("do"), QStringLiteral("if"),
        QStringLiteral("in"), QStringLiteral("is"), QStringLiteral("it"), QStringLiteral("me"),
        QStringLiteral("no"), QStringLiteral("of"), QStringLiteral("on"), QStringLiteral("or"),
        QStringLiteral("so"), QStringLiteral("to"), QStringLiteral("up"), QStringLiteral("us"),
        QStringLiteral("we")};
    return std::ranges::any_of(words, [word](const QString &entry) {
        return entry.compare(word, Qt::CaseInsensitive) == 0;
    });
}

} // namespace

std::vector<PdfFormulaAnalysis::Candidate> PdfFormulaAnalysis::findCandidates(const QString &text)
{
    const QStringView view(text);
    const auto lines = splitTextLines(view);
    static const QRegularExpression equationLabel(QStringLiteral(
        "(?:\\([A-Z]?(?:[.·-])?\\d+[a-z]?\\)|ð[A-Z]?\\d+[a-z]?Þ)$"));
    std::vector<Candidate> displays;
    int lowerBound = 0;
    for (int line = 0; line < lines.size(); ++line) {
        const TextLine &end = lines[line];
        const auto label = equationLabel.matchView(end.text);
        if (!label.hasMatch())
            continue;
        const int labelStart = end.start + int(label.capturedStart());
        const QStringView trailing = end.text.first(label.capturedStart()).trimmed();
        if (!trailing.isEmpty() && !isDisplayFragment(trailing))
            continue;

        int start = labelStart;
        if (!trailing.isEmpty())
            start = end.start;
        for (int previous = line - 1; previous >= lowerBound; --previous) {
            const auto &part = lines[previous];
            if (labelStart - part.start > 420 || !isDisplayFragment(part.text)
                || equationLabel.matchView(part.text).hasMatch())
                break;
            start = part.start;
        }
        const auto body = view.sliced(start, labelStart - start).trimmed();
        if (body.size() < 3 || !std::ranges::any_of(body, operatorGlyph))
            continue;
        const int last = start + int(body.size());
        displays.push_back({start, last, labelStart, int(label.capturedLength()), true});
        lowerBound = line + 1;
    }

    static const QRegularExpression tokens(QStringLiteral("[\\p{L}\\p{N}\\p{M}]+|\\S"));
    static const QRegularExpression function(QStringLiteral(
        "^[\\p{L}][\\p{L}\\p{N}]{0,2}\\([^()]+\\)$"));
    static const QRegularExpression prefix(QStringLiteral("^[A-Z][a-z]{2,4}$"));
    static const QRegularExpression minus(QStringLiteral(
        "^[\\p{L}\\p{N}]{1,2}\\s*-\\s*[\\p{L}\\p{N}]{1,2}$"));
    std::vector<Candidate> candidates = displays;
    const auto scanInline = [&](int first, int last) {
        const auto section = view.sliced(first, last - first);
        auto matches = tokens.globalMatchView(section);
        int begin = -1;
        int end = -1;
        int depth = 0;
        const auto finish = [&] {
            if (begin >= 0 && end > begin + 1 && end - begin <= 145) {
                auto span = view.sliced(begin, end - begin);
                const bool letters = std::ranges::any_of(span, [](QChar c) { return c.isLetter(); });
                const bool digits = std::ranges::any_of(span, [](QChar c) { return c.isDigit(); });
                const bool binary = std::ranges::any_of(span, [](QChar c) { return c != u'-' && operatorGlyph(c); })
                    || minus.matchView(span).hasMatch();
                const bool call = function.matchView(span).hasMatch();
                const bool special = std::ranges::any_of(span, greek);
                const bool newLine = span.contains(u'\n');
                static const QString numericOperators = QStringLiteral("+−±×÷√");
                const bool arithmetic = !letters && digits && std::ranges::any_of(span, [](QChar c) {
                    return relation(c) || numericOperators.contains(c);
                });
                if (arithmetic || (letters && (binary || call || (special && span.size() <= 12)
                    || (newLine && (digits || span.size() <= 12)))))
                    candidates.push_back({begin, end, 0, 0, arithmetic || binary || call});
            }
            begin = -1;
            end = -1;
            depth = 0;
        };
        while (matches.hasNext()) {
            const auto match = matches.next();
            const QStringView token = match.capturedView();
            const int start = first + int(match.capturedStart());
            const int stop = first + int(match.capturedEnd());
            const QChar ch = token.front();
            const auto left = start > first ? view.first(start).last(qMin(12, start)).trimmed() : QStringView{};
            const auto right = stop < last ? view.sliced(stop, qMin(12, last - stop)).trimmed() : QStringView{};
            const bool besideRelation = (!left.isEmpty() && operatorGlyph(left.back()))
                || (!right.isEmpty() && operatorGlyph(right.front()));
            const bool isolated = start > 0 && stop < view.size()
                && view[start - 1] == u'\n' && (view[stop] == u'\r' || view[stop] == u'\n');
            bool part = false;
            if (ch.isLetterOrNumber()) {
                part = (isFormulaWord(token) && (!isShortProse(token) || besideRelation))
                    || (isolated && token.size() <= 8) || (besideRelation && prefix.matchView(token).hasMatch());
                if (token == u"a" && !besideRelation && depth == 0)
                    part = false;
            } else if (operatorGlyph(ch) || ch.category() == QChar::Mark_NonSpacing) {
                part = true;
            } else if (ch == u'(' || ch == u'[' || ch == u'{' || ch == u'ð') {
                ++depth;
                part = true;
            } else if ((ch == u')' || ch == u']' || ch == u'}' || ch == u'Þ') && depth > 0) {
                --depth;
                part = true;
            } else if (ch == u',' && depth > 0) {
                part = true;
            } else if (ch == u'.' && start > first && stop < last && view[start - 1].isDigit() && view[stop].isDigit()) {
                part = true;
            }
            if (!part) {
                finish();
                continue;
            }
            if (begin < 0)
                begin = start;
            end = stop;
        }
        finish();
    };
    int offset = 0;
    for (const auto &display : displays) {
        scanInline(offset, display.first);
        offset = display.labelStart + display.labelLength;
    }
    scanInline(offset, int(text.size()));
    std::ranges::sort(candidates, {}, &Candidate::first);
    return candidates;
}

std::optional<PdfFormula> PdfFormulaAnalysis::validate(QPdfDocument &document, int page, const Candidate &candidate)
{
    const auto selection = document.getSelectionAtIndex(page, candidate.first, candidate.last - candidate.first);
    QList<QRectF> regions;
    QRectF bounds;
    for (const auto &polygon : selection.bounds()) {
        const QRectF rect = polygon.boundingRect();
        // TeX's = and + sometimes have a zero-height glyph rectangle.
        if (rect.width() <= 0)
            continue;
        const auto visible = rect.height() > 0 ? rect : rect.adjusted(0, -0.5, 0, 0.5);
        regions.append(visible);
        bounds = bounds.united(visible);
    }
    if (regions.isEmpty() || !bounds.isValid())
        return {};

    if (candidate.labelLength) {
        const auto label = document.getSelectionAtIndex(page, candidate.labelStart, candidate.labelLength);
        const QRectF number = label.boundingRectangle();
        const qreal gap = qMax(number.left() - bounds.right(), bounds.left() - number.right());
        if (!number.isValid() || gap < 9 || number.center().y() < bounds.top() - 7
            || number.center().y() > bounds.bottom() + 7 || bounds.height() > 92)
            return {};
    } else {
        if (bounds.height() > 24 || (!candidate.strong && regions.size() < 2))
            return {};
        for (qsizetype i = 1; i < regions.size(); ++i) {
            const auto &a = regions[i - 1];
            const auto &b = regions[i];
            if (qMax(b.left() - a.right(), a.left() - b.right()) > 12
                || qMax(b.top() - a.bottom(), a.top() - b.bottom()) > 8)
                return {};
        }
        if (!candidate.strong) {
            const auto &a = regions.first();
            const auto &b = regions.last();
            if (qAbs(a.center().y() - b.center().y()) < 1.5)
                return {};
        }
    }
    return PdfFormula{candidate.first, candidate.last, bounds.adjusted(-0.6, -0.6, 0.6, 0.6),
                      regions.first(), regions.last()};
}

bool PdfFormulaAnalysis::step(QPdfDocument &document)
{
    if (!initialized_) {
        candidates_ = findCandidates(document.getAllText(page_).text());
        initialized_ = true;
        return candidates_.empty();
    }
    if (next_ < candidates_.size()) {
        if (auto found = validate(document, page_, candidates_[next_]))
            formulas_.append(*found);
        ++next_;
    }
    return next_ == candidates_.size();
}

std::optional<PdfFormula> PdfFormulaAnalysis::around(QPdfDocument &document, int page,
                                                    const QPdfSelection &text, int index, QPointF point)
{
    const auto candidates = findCandidates(text.text());
    for (const auto &candidate : candidates) {
        if (candidate.first <= index && index <= candidate.last) {
            if (auto found = validate(document, page, candidate); found && found->bounds.contains(point))
                return found;
        }
    }
    return {};
}

} // namespace pdfreader
#endif

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
