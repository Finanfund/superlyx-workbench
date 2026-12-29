#include "PdfPrinting.h"

#include "PdfRenderLimits.h"

#include <QPainter>
#include <QPdfDocument>
#include <QPrinter>

namespace pdfreader {

bool printPdfDocument(QPdfDocument &document, QPrinter &printer, int currentPage)
{
    if (!printer.isValid() || document.status() != QPdfDocument::Status::Ready)
        return false;

    int firstPage = 1;
    int lastPage = document.pageCount();
    switch (printer.printRange()) {
    case QPrinter::AllPages:
        break;
    case QPrinter::CurrentPage:
        firstPage = lastPage = currentPage + 1;
        break;
    case QPrinter::PageRange:
        firstPage = printer.fromPage();
        lastPage = printer.toPage();
        break;
    case QPrinter::Selection:
        return false;
    }
    if (firstPage < 1 || lastPage < firstPage || lastPage > document.pageCount())
        return false;

    printer.setFullPage(false);
    const QSizeF printableSize(printer.width(), printer.height());
    const int printerDpi = printer.resolution();
    if (printableSize.isEmpty() || printerDpi <= 0)
        return false;

    const QRectF printableArea(QPointF(), printableSize);
    constexpr qreal maximumRasterDpi = 300;
    const qreal rasterScale = qMin(1.0, maximumRasterDpi / printerDpi);
    QPdfDocumentRenderOptions options;
    auto renderFlags = QPdfDocumentRenderOptions::RenderFlags(QPdfDocumentRenderOptions::RenderFlag::Annotations);
    if (printer.colorMode() == QPrinter::GrayScale)
        renderFlags |= QPdfDocumentRenderOptions::RenderFlag::Grayscale;
    options.setRenderFlags(renderFlags);

    QPainter painter;
    for (int page = firstPage - 1; page < lastPage; ++page) {
        const QSizeF points = document.pagePointSize(page);
        const QSizeF fitted = points.isEmpty() ? QSizeF() : points.scaled(printableSize, Qt::KeepAspectRatio);
        const QSize pixels = lyx::frontend::boundedPdfRasterSize(fitted * rasterScale);
        QImage image;
        if (!pixels.isEmpty())
            image = document.render(page, pixels, options);
        if (image.isNull()) {
            if (painter.isActive())
                printer.abort();
            return false;
        }

        // Flatten PDF transparency onto white so the driver receives an opaque bitmap.
        {
            QPainter whiteBacking(&image);
            whiteBacking.setCompositionMode(QPainter::CompositionMode_DestinationOver);
            whiteBacking.fillRect(image.rect(), Qt::white);
        }
        image.reinterpretAsFormat(QImage::Format_RGB32);

        if (painter.isActive()) {
            if (!printer.newPage()) {
                printer.abort();
                return false;
            }
        } else {
            if (!painter.begin(&printer))
                return false;
            painter.setRenderHint(QPainter::SmoothPixmapTransform);
        }
        QRectF target(QPointF(), fitted);
        target.moveCenter(printableArea.center());
        painter.drawImage(target, image);
    }
    if (!painter.end())
        return false;
    const auto state = printer.printerState();
    return state != QPrinter::Error && state != QPrinter::Aborted;
}

} // namespace pdfreader
