#include "PdfAnnotations.h"
#include "PdfHighlights.h"

#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QLockFile>
#include <QPdfDocument>
#include <QSaveFile>
#include <QSet>
#include <QStandardPaths>
#include <QTemporaryDir>
#include <QUuid>

#include <algorithm>
#include <cmath>
#include <utility>

namespace pdfreader {
namespace {

constexpr int formatVersion = 1;

bool fail(QString *error, const QString &message)
{
    if (error)
        *error = message;
    return false;
}

bool validAnnotation(const PdfAnnotation &annotation)
{
    if (annotation.id.isEmpty() || annotation.page < 0 || !annotation.color.isValid()
        || annotation.selectedText.trimmed().isEmpty() || annotation.polygons.isEmpty()
        || (!annotation.highlight && annotation.comment.trimmed().isEmpty())) {
        return false;
    }

    for (const QPolygonF &polygon : annotation.polygons) {
        if (polygon.size() < 3)
            return false;
        for (const QPointF &point : polygon) {
            if (!std::isfinite(point.x()) || !std::isfinite(point.y()))
                return false;
        }
    }
    return true;
}

bool decodeAnnotation(const QJsonValue &value, PdfAnnotation &annotation)
{
    const QJsonObject object = value.toObject();
    const QJsonValue id = object.value(QStringLiteral("id"));
    const QJsonValue page = object.value(QStringLiteral("page"));
    const QJsonValue color = object.value(QStringLiteral("color"));
    const QJsonValue selectedText = object.value(QStringLiteral("selectedText"));
    const QJsonValue comment = object.value(QStringLiteral("comment"));
    const QJsonValue highlight = object.value(QStringLiteral("highlight"));
    const QJsonValue polygons = object.value(QStringLiteral("polygons"));
    if (object.size() != 7 || !id.isString() || !color.isString() || !selectedText.isString()
        || !comment.isString() || !highlight.isBool() || !polygons.isArray()) {
        return false;
    }

    annotation.id = id.toString();
    annotation.page = page.toInt(-1);
    annotation.selectedText = selectedText.toString();
    annotation.comment = comment.toString();
    annotation.highlight = highlight.toBool();
    const QString colorName = color.toString();
    if (colorName.size() != 9 || !colorName.startsWith(u'#'))
        return false;
    annotation.color = QColor::fromString(colorName);

    const QJsonArray encodedPolygons = polygons.toArray();
    for (const QJsonValue &encodedPolygon : encodedPolygons) {
        const QJsonArray points = encodedPolygon.toArray();
        QPolygonF polygon;
        for (const QJsonValue &encodedPoint : points) {
            const QJsonArray point = encodedPoint.toArray();
            if (point.size() != 2 || !point.at(0).isDouble() || !point.at(1).isDouble())
                return false;
            polygon.append(QPointF(point.at(0).toDouble(), point.at(1).toDouble()));
        }
        annotation.polygons.append(polygon);
    }
    return validAnnotation(annotation);
}

QJsonObject encodeAnnotation(const PdfAnnotation &annotation)
{
    QJsonArray polygons;
    for (const QPolygonF &polygon : annotation.polygons) {
        QJsonArray points;
        for (const QPointF &point : polygon)
            points.append(QJsonArray{point.x(), point.y()});
        polygons.append(points);
    }

    return {{QStringLiteral("id"), annotation.id},
            {QStringLiteral("page"), annotation.page},
            {QStringLiteral("polygons"), polygons},
            {QStringLiteral("color"), annotation.color.name(QColor::HexArgb)},
            {QStringLiteral("selectedText"), annotation.selectedText},
            {QStringLiteral("comment"), annotation.comment},
            {QStringLiteral("highlight"), annotation.highlight}};
}

bool loadAnnotations(const QString &path, const QString &fingerprint,
                     QList<PdfAnnotation> &annotations, QString *error,
                     const QList<PdfAnnotation> &fallback = {})
{
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        if (QFileInfo::exists(path))
            return fail(error, QStringLiteral("Could not open PDF annotations: %1").arg(file.errorString()));
        annotations = fallback;
        return true;
    }

    const QByteArray bytes = file.readAll();
    if (file.error() != QFileDevice::NoError)
        return fail(error, QStringLiteral("Could not read PDF annotations: %1").arg(file.errorString()));

    const QJsonObject data = QJsonDocument::fromJson(bytes).object();
    const QJsonValue records = data.value(QStringLiteral("annotations"));
    if (data.size() != 3 || data.value(QStringLiteral("version")).toInt() != formatVersion
        || data.value(QStringLiteral("sha256")).toString() != fingerprint || !records.isArray()) {
        return fail(error, QStringLiteral("The PDF annotation file has an invalid format: %1").arg(path));
    }

    QList<PdfAnnotation> parsed;
    QSet<QString> ids;
    const QJsonArray encodedAnnotations = records.toArray();
    for (const QJsonValue &value : encodedAnnotations) {
        PdfAnnotation annotation;
        if (!decodeAnnotation(value, annotation) || ids.contains(annotation.id))
            return fail(error, QStringLiteral("The PDF annotation file contains an invalid entry: %1").arg(path));
        ids.insert(annotation.id);
        parsed.append(std::move(annotation));
    }

    annotations = std::move(parsed);
    return true;
}

bool saveAnnotations(const QString &path, const QString &fingerprint,
                     const QList<PdfAnnotation> &annotations, QString *error)
{
    QJsonArray records;
    for (const PdfAnnotation &annotation : annotations)
        records.append(encodeAnnotation(annotation));

    const QJsonDocument data(QJsonObject{{QStringLiteral("version"), formatVersion},
                                         {QStringLiteral("sha256"), fingerprint},
                                         {QStringLiteral("annotations"), records}});
    const QByteArray bytes = data.toJson(QJsonDocument::Compact);
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly) || file.write(bytes) != bytes.size() || !file.commit())
        return fail(error, QStringLiteral("Could not save PDF annotations: %1").arg(file.errorString()));
    return true;
}

template<typename Notes>
auto findAnnotation(Notes &annotations, const QString &id)
{
    return std::find_if(annotations.begin(), annotations.end(), [&id](const PdfAnnotation &annotation) {
        return annotation.id == id;
    });
}

QString fingerprintFile(const QString &path, QString *error)
{
    const QFileInfo before(path);
    if (!before.isFile()) {
        fail(error, QStringLiteral("The PDF file is unavailable for reading annotations."));
        return {};
    }
    const qint64 sourceSize = before.size();
    const QDateTime modified = before.lastModified();
    const QString canonicalPath = before.canonicalFilePath();
    QFile pdf(path);
    if (!pdf.open(QIODevice::ReadOnly)) {
        fail(error, QStringLiteral("Could not read the PDF for annotations: %1").arg(pdf.errorString()));
        return {};
    }
    QCryptographicHash hash(QCryptographicHash::Sha256);
    if (!hash.addData(&pdf)) {
        fail(error, QStringLiteral("Could not read the PDF for annotations: %1").arg(pdf.errorString()));
        return {};
    }
    const QFileInfo after(path);
    if (!after.isFile() || pdf.pos() != sourceSize || after.size() != sourceSize
        || after.lastModified() != modified || after.canonicalFilePath() != canonicalPath) {
        fail(error, QStringLiteral("The PDF changed while reading its annotations. Reopen it to retry."));
        return {};
    }
    return QString::fromLatin1(hash.result().toHex());
}

bool copyStagedPdf(const QString &source, QSaveFile &target, QString *error)
{
    QFile input(source);
    if (!input.open(QIODevice::ReadOnly) || !target.open(QIODevice::WriteOnly)) {
        const auto detail = input.isOpen() ? target.errorString() : input.errorString();
        return fail(error, QStringLiteral("Could not prepare the PDF file for saving: %1").arg(detail));
    }
    QByteArray buffer(1024 * 1024, Qt::Uninitialized);
    while (!input.atEnd()) {
        const qint64 bytes = input.read(buffer.data(), buffer.size());
        if (bytes <= 0 || target.write(buffer.constData(), bytes) != bytes) {
            const auto detail = bytes <= 0 ? input.errorString() : target.errorString();
            return fail(error, QStringLiteral("Could not prepare the PDF file for saving: %1").arg(detail));
        }
    }
    return true;
}

} // namespace

PdfAnnotationStore::PdfAnnotationStore(QString directory)
    : directory_(std::move(directory))
{}

bool PdfAnnotationStore::open(const QString &pdfPath, QString *error)
{
    if (error)
        error->clear();
    pdfPath_.clear();
    fingerprint_.clear();
    storagePath_.clear();
    embeddedAnnotations_.clear();
    annotations_.clear();

    QString directory = directory_;
    if (directory.isEmpty()) {
        const QString localData = QStandardPaths::writableLocation(QStandardPaths::AppLocalDataLocation);
        if (localData.isEmpty())
            return fail(error, QStringLiteral("The PDF annotation data directory is unavailable."));
        directory = QDir(localData).filePath(QStringLiteral("annotations"));
    }

    const QString canonicalPath = QFileInfo(pdfPath).canonicalFilePath();
    const QString fingerprint = fingerprintFile(canonicalPath, error);
    if (fingerprint.isEmpty())
        return false;
    const QString path = QDir(directory).absoluteFilePath(fingerprint + QStringLiteral(".json"));
    if (!QFileInfo::exists(path))
        embeddedAnnotations_ = readPdfHighlights(canonicalPath);
    if (!loadAnnotations(path, fingerprint, annotations_, error, embeddedAnnotations_))
        return false;

    pdfPath_ = canonicalPath;
    fingerprint_ = fingerprint;
    storagePath_ = path;
    return true;
}

bool PdfAnnotationStore::add(PdfAnnotation annotation, QString *error)
{
    return addMany({std::move(annotation)}, error);
}

bool PdfAnnotationStore::addMany(QList<PdfAnnotation> annotations, QString *error)
{
    return mutate(Operation::Add, std::move(annotations), {}, error);
}

bool PdfAnnotationStore::update(const PdfAnnotation &annotation, QString *error)
{
    return mutate(Operation::Update, {annotation}, annotation.id, error);
}

bool PdfAnnotationStore::remove(const QString &id, QString *error)
{
    return mutate(Operation::Remove, {}, id, error);
}

PdfAnnotationStore::PdfSaveResult PdfAnnotationStore::savePdf(int pageCount,
        const std::function<void()> &releaseSource, QString *error)
{
    if (error)
        error->clear();
    auto failure = [error](const QString &message) {
        fail(error, message);
        return PdfSaveResult::Failed;
    };
    if (storagePath_.isEmpty())
        return failure(QStringLiteral("Open a PDF with readable annotation storage first."));
    if (annotations_.isEmpty() && !QFileInfo::exists(storagePath_))
        return PdfSaveResult::Unchanged;
    if (!QDir().mkpath(QFileInfo(storagePath_).absolutePath()))
        return failure(QStringLiteral("Could not create the PDF annotation data directory."));

    QLockFile lock(storagePath_ + QStringLiteral(".lock"));
    lock.setStaleLockTime(0);
    if (!lock.tryLock(250))
        return failure(QStringLiteral("Could not lock the PDF annotations for saving. Try again."));

    QList<PdfAnnotation> current;
    if (!loadAnnotations(storagePath_, fingerprint_, current, error, embeddedAnnotations_))
        return PdfSaveResult::Failed;
    if (fingerprintFile(pdfPath_, nullptr) != fingerprint_)
        return failure(QStringLiteral("The PDF changed after it was opened. Reopen it before saving."));

    QTemporaryDir staging;
    if (!staging.isValid())
        return failure(QStringLiteral("Could not create a temporary location for the updated PDF."));
    const QString stagedPath = staging.filePath(QStringLiteral("highlights.pdf"));
    switch (writePdfHighlights(pdfPath_, stagedPath, current, error)) {
    case PdfHighlightWriteResult::Failed:
        return PdfSaveResult::Failed;
    case PdfHighlightWriteResult::Unchanged:
        annotations_ = std::move(current);
        return PdfSaveResult::Unchanged;
    case PdfHighlightWriteResult::Written:
        break;
    }

    if (!QFileInfo(pdfPath_).isWritable())
        return failure(QStringLiteral("This PDF is read-only. Its highlights are still saved in the reader."));
    {
        QPdfDocument verification;
        if (verification.load(stagedPath) != QPdfDocument::Error::None
            || verification.status() != QPdfDocument::Status::Ready || verification.pageCount() != pageCount) {
            return failure(QStringLiteral("The updated PDF could not be verified."));
        }
    }
    const QString newFingerprint = fingerprintFile(stagedPath, error);
    if (newFingerprint.isEmpty())
        return PdfSaveResult::Failed;

    QSaveFile target(pdfPath_);
    target.setDirectWriteFallback(false);
    if (!copyStagedPdf(stagedPath, target, error))
        return PdfSaveResult::Failed;

    const QString newStoragePath = QFileInfo(storagePath_).dir().absoluteFilePath(newFingerprint + QStringLiteral(".json"));
    QLockFile newLock(newStoragePath + QStringLiteral(".lock"));
    newLock.setStaleLockTime(0);
    if (!newLock.tryLock(250))
        return failure(QStringLiteral("Could not lock the updated PDF annotations. Try again."));

    const bool exists = QFileInfo::exists(newStoragePath);
    if (exists) {
        QList<PdfAnnotation> existing;
        if (!loadAnnotations(newStoragePath, newFingerprint, existing, error))
            return PdfSaveResult::Failed;
        if (existing.size() != current.size())
            return failure(QStringLiteral("The updated PDF already has different local annotations."));
        for (const auto &annotation : std::as_const(current)) {
            const auto other = findAnnotation(std::as_const(existing), annotation.id);
            if (other == existing.cend() || encodeAnnotation(*other) != encodeAnnotation(annotation))
                return failure(QStringLiteral("The updated PDF already has different local annotations."));
        }
    } else if (!saveAnnotations(newStoragePath, newFingerprint, current, error)) {
        return PdfSaveResult::Failed;
    }

    // The new sidecar is prepared before publishing the PDF so comments survive an interrupted save.
    releaseSource();
    if (fingerprintFile(pdfPath_, nullptr) != fingerprint_) {
        if (!exists)
            QFile::remove(newStoragePath);
        fail(error, QStringLiteral("The PDF changed while it was being saved. Reopen it to retry."));
        return PdfSaveResult::SourceChanged;
    }
    if (!target.commit()) {
        if (!exists)
            QFile::remove(newStoragePath);
        return failure(QStringLiteral("Could not replace the PDF file: %1").arg(target.errorString()));
    }

    fingerprint_ = newFingerprint;
    storagePath_ = newStoragePath;
    embeddedAnnotations_.clear();
    annotations_ = std::move(current);
    return PdfSaveResult::Saved;
}

bool PdfAnnotationStore::mutate(Operation operation, QList<PdfAnnotation> additions,
                                const QString &id, QString *error)
{
    if (error)
        error->clear();
    if (storagePath_.isEmpty())
        return fail(error, QStringLiteral("Open a PDF with readable annotation storage first."));
    if (operation == Operation::Add && additions.isEmpty())
        return true;

    for (PdfAnnotation &annotation : additions) {
        if (operation == Operation::Add && annotation.id.isEmpty())
            annotation.id = QUuid::createUuid().toString(QUuid::WithoutBraces);
        if (!validAnnotation(annotation))
            return fail(error, QStringLiteral("A PDF annotation is missing its selection, color or comment."));
        annotation.color = QColor::fromRgba(annotation.color.rgba());
    }

    if (!QDir().mkpath(QFileInfo(storagePath_).absolutePath()))
        return fail(error, QStringLiteral("Could not create the PDF annotation data directory."));

    QLockFile lock(storagePath_ + QStringLiteral(".lock"));
    lock.setStaleLockTime(0);
    if (!lock.tryLock(250))
        return fail(error, QStringLiteral("Could not lock the PDF annotations for saving. Try again."));

    // Read inside the lock so unrelated edits from other windows are included in this write.
    QList<PdfAnnotation> current;
    if (!loadAnnotations(storagePath_, fingerprint_, current, error, embeddedAnnotations_))
        return false;

    if (operation == Operation::Add) {
        QSet<QString> ids;
        for (const PdfAnnotation &existing : std::as_const(current))
            ids.insert(existing.id);
        for (const PdfAnnotation &annotation : std::as_const(additions)) {
            if (ids.contains(annotation.id))
                return fail(error, QStringLiteral("A PDF annotation with the same identifier already exists."));
            ids.insert(annotation.id);
        }
        current.append(std::move(additions));
    } else {
        const auto previous = findAnnotation(std::as_const(annotations_), id);
        const auto latest = findAnnotation(current, id);
        if (previous == annotations_.cend() || latest == current.end()
            || encodeAnnotation(*previous) != encodeAnnotation(*latest)) {
            return fail(error, QStringLiteral("This PDF annotation changed in another window. Reopen the PDF to refresh."));
        }
        if (operation == Operation::Update)
            *latest = std::move(additions.first());
        else
            current.erase(latest);
    }

    if (!saveAnnotations(storagePath_, fingerprint_, current, error))
        return false;
    annotations_ = std::move(current);
    return true;
}

} // namespace pdfreader
