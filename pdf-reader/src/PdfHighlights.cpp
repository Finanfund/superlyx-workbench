#include "PdfHighlights.h"

#include <QCoreApplication>
#include <QHash>
#include <QSet>
#include <QUuid>

#include <qpdf/QPDF.hh>
#include <qpdf/QPDFAcroFormDocumentHelper.hh>
#include <qpdf/QPDFExc.hh>
#include <qpdf/QPDFPageDocumentHelper.hh>
#include <qpdf/QPDFWriter.hh>

#include <array>
#include <cmath>
#include <exception>
#include <limits>
#include <utility>
#include <vector>

namespace pdfreader {
namespace {

using Object = QPDFObjectHandle;
constexpr auto annotationPrefix = "SuperLyX-";
constexpr auto selectedTextKey = "/SuperLyXSelectedText";
constexpr auto opacity = 83.0 / 255.0;

QString message(const char *source)
{
    return QCoreApplication::translate("PdfHighlights", source);
}

PdfHighlightWriteResult fail(QString *error, const QString &detail)
{
    if (error)
        *error = detail;
    return PdfHighlightWriteResult::Failed;
}

void openPdf(QPDF &pdf, const QString &path)
{
    pdf.setSuppressWarnings(true);
    pdf.setAttemptRecovery(false);
    pdf.processFile(path.toUtf8().constData());
}

QRectF boxRectangle(const Object &box)
{
    const auto coordinates = box.getArrayAsRectangle();
    return QRectF(QPointF(coordinates.llx, coordinates.lly),
                  QPointF(coordinates.urx, coordinates.ury)).normalized();
}

struct PageCoordinates {
    explicit PageCoordinates(QPDFPageObjectHelper &page)
    {
        const QRectF media = boxRectangle(page.getMediaBox());
        const QRectF crop = boxRectangle(page.getCropBox());
        box = crop.isEmpty() ? media : media.intersected(crop);
        const auto rotate = page.getAttribute("/Rotate", false);
        if (rotate.isInteger() && rotate.getIntValue() % 90 == 0)
            rotation = int((rotate.getIntValue() % 360 + 360) % 360);
        const bool transposed = rotation == 90 || rotation == 270;
        width = transposed ? box.height() : box.width();
        height = transposed ? box.width() : box.height();
    }

    bool valid() const
    {
        return !box.isEmpty() && std::isfinite(width) && std::isfinite(height)
            && width >= 0.5 && height >= 0.5 && width < std::numeric_limits<int>::max()
            && height < std::numeric_limits<int>::max();
    }

    // Qt PDF gets selection bounds in the PDFium device rectangle rounded to points.
    QPointF toPdf(QPointF point) const
    {
        const qreal x = point.x() * width / qRound(width);
        const qreal y = point.y() * height / qRound(height);
        switch (rotation) {
        case 90:  return {box.left() + y, box.top() + x};
        case 180: return {box.right() - x, box.top() + y};
        case 270: return {box.right() - y, box.bottom() - x};
        default:  return {box.left() + x, box.bottom() - y};
        }
    }

    QPointF toView(QPointF point) const
    {
        QPointF view;
        switch (rotation) {
        case 90:  view = {point.y() - box.top(), point.x() - box.left()}; break;
        case 180: view = {box.right() - point.x(), point.y() - box.top()}; break;
        case 270: view = {box.bottom() - point.y(), box.right() - point.x()}; break;
        default:  view = {point.x() - box.left(), box.bottom() - point.y()}; break;
        }
        return {view.x() * qRound(width) / width, view.y() * qRound(height) / height};
    }

    QRectF box;
    qreal width;
    qreal height;
    int rotation = 0;
};

QString ownedId(const Object &annotation)
{
    if (!annotation.isDictionary() || !annotation.getKey("/Subtype").isNameAndEquals("/Highlight")
        || !annotation.getKey("/NM").isString() || !annotation.getKey(selectedTextKey).isString()) {
        return {};
    }
    const auto name = QString::fromStdString(annotation.getKey("/NM").getStringValue());
    const QLatin1StringView prefix(annotationPrefix);
    if (!name.startsWith(prefix))
        return {};
    const auto id = name.sliced(prefix.size());
    return QUuid::fromString(id).isNull() ? QString() : id;
}

PdfAnnotation readHighlight(const Object &annotation, const PageCoordinates &coordinates, int page,
                            const QString &id)
{
    PdfAnnotation highlight;
    const auto quad = annotation.getKey("/QuadPoints");
    const auto rgb = annotation.getKey("/C");
    if (!coordinates.valid() || !quad.isArray() || !rgb.isArray() || rgb.getArrayNItems() != 3
        || quad.getArrayNItems() == 0 || quad.getArrayNItems() % 8 != 0) {
        return highlight;
    }
    std::array<double, 3> color;
    for (int i = 0; i < int(color.size()); ++i) {
        const auto component = rgb.getArrayItem(i);
        if (!component.isNumber())
            return {};
        color[i] = component.getNumericValue();
        if (!(color[i] >= 0 && color[i] <= 1))
            return {};
    }
    for (int index = 0; index < quad.getArrayNItems(); index += 8) {
        QPolygonF polygon;
        for (int offset = 0; offset < 8; offset += 2) {
            const auto x = quad.getArrayItem(index + offset);
            const auto y = quad.getArrayItem(index + offset + 1);
            if (!x.isNumber() || !y.isNumber() || !std::isfinite(x.getNumericValue())
                || !std::isfinite(y.getNumericValue())) {
                return {};
            }
            polygon.append(coordinates.toView({x.getNumericValue(), y.getNumericValue()}));
        }
        const QRectF bounds = polygon.boundingRect();
        if (bounds.isEmpty())
            return {};
        highlight.polygons.append(QPolygonF(bounds));
    }
    highlight.selectedText = QString::fromStdString(annotation.getKey(selectedTextKey).getUTF8Value());
    if (highlight.selectedText.trimmed().isEmpty())
        return {};
    highlight.id = id;
    highlight.page = page;
    highlight.color = QColor::fromRgbF(color[0], color[1], color[2]);
    return highlight;
}

bool sameHighlight(const PdfAnnotation &first, const PdfAnnotation &second)
{
    if (first.page != second.page || first.selectedText != second.selectedText
        || first.color.rgb() != second.color.rgb() || first.polygons.size() != second.polygons.size()) {
        return false;
    }
    constexpr qreal tolerance = 0.01;
    for (qsizetype i = 0; i < first.polygons.size(); ++i) {
        const QRectF a = first.polygons.at(i).boundingRect();
        const QRectF b = second.polygons.at(i).boundingRect();
        if (qAbs(a.left() - b.left()) > tolerance || qAbs(a.top() - b.top()) > tolerance
            || qAbs(a.right() - b.right()) > tolerance || qAbs(a.bottom() - b.bottom()) > tolerance) {
            return false;
        }
    }
    return true;
}

Object real(double value)
{
    return Object::newReal(value, 5);
}

Object rectangleArray(const QRectF &bounds)
{
    return Object::newArray(std::vector<Object>{real(bounds.left()), real(bounds.top()),
        real(bounds.right()), real(bounds.bottom())});
}

Object makeHighlight(QPDF &pdf, const Object &page, const PageCoordinates &coordinates,
                     const PdfAnnotation &annotation)
{
    std::vector<Object> quadPoints;
    QPolygonF allPoints;
    for (const QPolygonF &selection : annotation.polygons) {
        const QRectF bounds = selection.boundingRect();
        if (!bounds.isValid())
            return Object::newNull();
        // Acrobat and PDFium expect top-left, top-right, bottom-left, bottom-right.
        for (const QPointF &corner : {bounds.topLeft(), bounds.topRight(), bounds.bottomLeft(), bounds.bottomRight()}) {
            const QPointF point = coordinates.toPdf(corner);
            allPoints.append(point);
            quadPoints.push_back(real(point.x()));
            quadPoints.push_back(real(point.y()));
        }
    }
    const QRectF rect = allPoints.boundingRect();
    if (rect.isEmpty())
        return Object::newNull();

    const QColor color = annotation.color;
    const auto rgb = Object::newArray(std::vector<Object>{real(color.redF()), real(color.greenF()), real(color.blueF())});
    std::string content = "q /GS gs " + real(color.redF()).unparse() + " " + real(color.greenF()).unparse()
        + " " + real(color.blueF()).unparse() + " rg\n";
    for (qsizetype i = 0; i < allPoints.size(); i += 4) {
        for (int offset : {0, 1, 3, 2}) {
            const QPointF point = allPoints.at(i + offset) - rect.topLeft();
            content += real(point.x()).unparse() + " " + real(point.y()).unparse() + (offset == 0 ? " m\n" : " l\n");
        }
        content += "h f\n";
    }
    content += "Q\n";

    const auto graphicsState = Object::newDictionary({{"/BM", Object::newName("/Multiply")}, {"/ca", real(opacity)}});
    auto appearance = pdf.newStream(content);
    auto appearanceDictionary = appearance.getDict();
    appearanceDictionary.replaceKey("/Type", Object::newName("/XObject"));
    appearanceDictionary.replaceKey("/Subtype", Object::newName("/Form"));
    appearanceDictionary.replaceKey("/BBox", rectangleArray(QRectF(QPointF(), rect.size())));
    appearanceDictionary.replaceKey("/Resources", Object::newDictionary({
        {"/ExtGState", Object::newDictionary({{"/GS", graphicsState}})}
    }));

    auto dictionary = Object::newDictionary({
        {"/Type", Object::newName("/Annot")},
        {"/Subtype", Object::newName("/Highlight")},
        {"/Rect", rectangleArray(rect)},
        {"/QuadPoints", Object::newArray(quadPoints)},
        {"/P", page},
        {"/F", Object::newInteger(4)},
        {"/NM", Object::newString(annotationPrefix + annotation.id.toStdString())},
        {"/C", rgb},
        {"/CA", real(opacity)},
        {"/AP", Object::newDictionary({{"/N", appearance}})},
        {selectedTextKey, Object::newUnicodeString(annotation.selectedText.toUtf8().toStdString())}
    });
    return pdf.makeIndirectObject(dictionary);
}

QList<PdfAnnotation> readHighlights(QPDF &pdf)
{
    QList<PdfAnnotation> result;
    auto pages = QPDFPageDocumentHelper(pdf).getAllPages();
    for (int index = 0; index < int(pages.size()); ++index) {
        auto &page = pages.at(index);
        const auto annotations = page.getObjectHandle().getKey("/Annots");
        if (!annotations.isArray())
            continue;
        const PageCoordinates coordinates(page);
        for (int i = 0; i < annotations.getArrayNItems(); ++i) {
            const auto annotation = annotations.getArrayItem(i);
            const QString id = ownedId(annotation);
            if (id.isEmpty())
                continue;
            auto highlight = readHighlight(annotation, coordinates, index, id);
            if (!highlight.id.isEmpty())
                result.append(std::move(highlight));
        }
    }
    return result;
}

bool hasSignatures(QPDF &pdf)
{
    const auto permissions = pdf.getRoot().getKey("/Perms");
    if (!permissions.isNull())
        return true;
    for (auto field : QPDFAcroFormDocumentHelper(pdf).getFormFields()) {
        if (field.getFieldType() == "/Sig" && !field.getValue().isNull())
            return true;
    }
    return false;
}

} // namespace

QList<PdfAnnotation> readPdfHighlights(const QString &path)
{
    try {
        QPDF pdf;
        openPdf(pdf, path);
        return readHighlights(pdf);
    } catch (const std::exception &) {
        // The viewer can still use local annotations if embedded marks cannot be read.
        return {};
    }
}

PdfHighlightWriteResult writePdfHighlights(const QString &source, const QString &staged,
                                          const QList<PdfAnnotation> &annotations, QString *error)
{
    try {
        QPDF pdf;
        openPdf(pdf, source);
        if (pdf.isEncrypted())
            return fail(error, message("This PDF is encrypted. Its highlights are still saved in the reader."));

        auto pages = QPDFPageDocumentHelper(pdf).getAllPages();
        QMultiHash<int, const PdfAnnotation *> byPage;
        QHash<QString, const PdfAnnotation *> expected;
        for (const auto &annotation : annotations) {
            if (!annotation.highlight)
                continue;
            if (annotation.page < 0 || annotation.page >= int(pages.size()) || QUuid::fromString(annotation.id).isNull())
                return fail(error, message("A highlight does not have a valid page or identifier."));
            expected.insert(annotation.id, &annotation);
            byPage.insert(annotation.page, &annotation);
        }

        bool changed = false;
        for (int index = 0; index < int(pages.size()); ++index) {
            auto &page = pages.at(index);
            auto pageObject = page.getObjectHandle();
            const auto original = pageObject.getKey("/Annots");
            if (!original.isNull() && !original.isArray())
                return fail(error, message("This PDF contains an invalid annotation list."));
            const PageCoordinates coordinates(page);
            auto updated = Object::newArray();
            QSet<QString> kept;
            bool pageChanged = false;
            const int originalCount = original.isArray() ? original.getArrayNItems() : 0;
            for (int i = 0; i < originalCount; ++i) {
                const auto annotation = original.getArrayItem(i);
                const QString id = ownedId(annotation);
                if (id.isEmpty()) {
                    updated.appendItem(annotation);
                    continue;
                }
                const auto desired = expected.value(id, nullptr);
                const auto embedded = readHighlight(annotation, coordinates, index, id);
                if (embedded.id.isEmpty())
                    return fail(error, message("This PDF contains an invalid saved SuperLyX highlight."));
                if (desired && sameHighlight(*desired, embedded) && !kept.contains(id)) {
                    updated.appendItem(annotation);
                    kept.insert(id);
                } else {
                    pageChanged = true;
                }
            }
            const auto [first, last] = byPage.equal_range(index);
            for (auto i = first; i != last; ++i) {
                const auto &annotation = *i.value();
                if (kept.contains(annotation.id))
                    continue;
                if (!coordinates.valid())
                    return fail(error, message("A page has a size that cannot be used to save highlights."));
                const auto highlight = makeHighlight(pdf, pageObject, coordinates, annotation);
                if (highlight.isNull())
                    return fail(error, message("A highlight does not have valid text bounds."));
                updated.appendItem(highlight);
                pageChanged = true;
            }
            if (pageChanged) {
                pageObject.replaceKey("/Annots", updated);
                changed = true;
            }
        }
        if (!changed)
            return PdfHighlightWriteResult::Unchanged;
        if (hasSignatures(pdf))
            return fail(error, message("This PDF is digitally signed. Its highlights are still saved in the reader."));

        {
            QPDFWriter writer(pdf, staged.toUtf8().constData());
            writer.setStreamDataMode(qpdf_s_preserve);
            writer.setMinimumPDFVersion("1.4");
            writer.write();
        }
        QPDF check;
        openPdf(check, staged);
        const auto output = readHighlights(check);
        if (pdf.anyWarnings() || check.anyWarnings() || output.size() != expected.size())
            return fail(error, message("The updated PDF could not be verified."));
        for (const auto &annotation : output) {
            const auto desired = expected.take(annotation.id);
            if (!desired || !sameHighlight(*desired, annotation))
                return fail(error, message("The updated PDF could not be verified."));
        }
        return PdfHighlightWriteResult::Written;
    } catch (const QPDFExc &exception) {
        if (exception.getErrorCode() == qpdf_e_password)
            return fail(error, message("This PDF is encrypted. Its highlights are still saved in the reader."));
        return fail(error, message("The PDF could not be updated. Its highlights are still saved in the reader."));
    } catch (const std::exception &) {
        return fail(error, message("The PDF could not be updated. Its highlights are still saved in the reader."));
    }
}

} // namespace pdfreader
