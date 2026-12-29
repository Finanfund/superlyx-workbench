#pragma once

#include <QColor>
#include <QList>
#include <QPolygonF>
#include <QString>

#include <functional>

namespace pdfreader {

struct PdfAnnotation
{
    QString id;
    int page = -1;
    QList<QPolygonF> polygons; // QPdfSelection bounds in points from the page's upper-left corner.
    QColor color;
    QString selectedText;
    QString comment;
    bool highlight = true;
};

class PdfAnnotationStore
{
public:
    enum class PdfSaveResult { Unchanged, Saved, Failed, SourceChanged };

    // An empty directory uses the application's local data directory.
    explicit PdfAnnotationStore(QString directory = {});

    bool open(const QString &pdfPath, QString *error = nullptr);
    const QList<PdfAnnotation> &annotations() const { return annotations_; }
    bool add(PdfAnnotation annotation, QString *error = nullptr);
    bool addMany(QList<PdfAnnotation> annotations, QString *error = nullptr);
    bool update(const PdfAnnotation &annotation, QString *error = nullptr);
    bool remove(const QString &id, QString *error = nullptr);
    PdfSaveResult savePdf(int pageCount, const std::function<void()> &releaseSource,
                          QString *error = nullptr);

private:
    enum class Operation { Add, Update, Remove };

    bool mutate(Operation operation, QList<PdfAnnotation> additions,
                const QString &id, QString *error);

    QString directory_;
    QString pdfPath_;
    QString fingerprint_;
    QString storagePath_;
    QList<PdfAnnotation> embeddedAnnotations_;
    QList<PdfAnnotation> annotations_;
};

} // namespace pdfreader
