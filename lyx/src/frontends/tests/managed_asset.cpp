// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include "../qt/SuperLyxManagedAsset.h"

#include <QBuffer>
#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QImage>
#include <QImageReader>
#include <QPainter>
#include <QPdfWriter>
#include <QTemporaryDir>

#include <cstdio>
#include <thread>

#ifdef Q_OS_WIN
#include <qt_windows.h>
#else
#include <unistd.h>
#endif

using lyx::frontend::stageSuperLyxManagedAsset;
using lyx::frontend::validateSuperLyxManagedAssetReference;

namespace {

QJsonObject request(QByteArray const & bytes, QString const & format = QStringLiteral("png"))
{
	return {{QStringLiteral("format"), format},
		{QStringLiteral("contentBase64"), QString::fromLatin1(bytes.toBase64())}};
}

QJsonObject namedRequest(QByteArray const & bytes, QString const & name,
	QString const & format = QStringLiteral("png"))
{
	QJsonObject result = request(bytes, format);
	result.insert(QStringLiteral("name"), name);
	return result;
}

bool write(QString const & path, QByteArray const & bytes)
{
	QFile file(path);
	return file.open(QIODevice::WriteOnly) && file.write(bytes) == bytes.size();
}

bool ok(QJsonObject const & result)
{
	return result.value(QStringLiteral("ok")).toBool();
}

QByteArray raster(QImage const & image, char const * format)
{
	QBuffer buffer;
	if (!buffer.open(QIODevice::WriteOnly) || !image.save(&buffer, format))
		return {};
	return buffer.data();
}

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
QByteArray pdfFigure()
{
	QBuffer buffer;
	if (!buffer.open(QIODevice::WriteOnly))
		return {};
	{
		QPdfWriter writer(&buffer);
		QPainter painter(&writer);
		painter.drawLine(100, 100, 500, 350);
	}
	return buffer.data();
}
#endif

} // namespace

#define CHECK(condition) do { \
	if (!(condition)) { \
		std::fprintf(stderr, "Failed line %d: %s\n", __LINE__, #condition); \
		return 1; \
	} \
} while (false)

int main(int argc, char ** argv)
{
	QCoreApplication const app(argc, argv);
	bool const requireAllFormats = app.arguments().contains(QStringLiteral("--all-formats"));
	auto const formats = QImageReader::supportedImageFormats();
	if (requireAllFormats)
		CHECK(formats.contains("png") && formats.contains("jpeg")
			&& formats.contains("gif") && formats.contains("webp"));
	QTemporaryDir const fixture;
	CHECK(fixture.isValid());
	QTemporaryDir const profile;
	CHECK(profile.isValid());
	QDir const project(fixture.path());
	QString const document = project.filePath(QStringLiteral("figure-测试.lyx"));
	QString const missing = project.filePath(QStringLiteral("unsaved.lyx"));
	CHECK(write(document, "LyX fixture"));
	QImage image(4, 3, QImage::Format_RGB32);
	image.fill(Qt::red);
	QByteArray const png = raster(image, "PNG");
	CHECK(!png.isEmpty());
	QJsonObject const input = request(png);
	for (QString const & invalidName : {QString(), QStringLiteral("../orbit"), QStringLiteral("orbit.png"),
		QStringLiteral("Orbit"), QStringLiteral("orbit\n"), QStringLiteral("orbit--diagram"),
		QStringLiteral("123"), QStringLiteral("deadbeef"), QString(64, QLatin1Char('f')),
		QStringLiteral("con"), QStringLiteral("lpt9"), QString(65, QLatin1Char('x'))}) {
		CHECK(!ok(stageSuperLyxManagedAsset(document, namedRequest(png, invalidName), profile.path())));
	}
	CHECK(!ok(stageSuperLyxManagedAsset(missing, input)));
	CHECK(!ok(stageSuperLyxManagedAsset(document, request(png, QStringLiteral("pdf")))));
	CHECK(!ok(stageSuperLyxManagedAsset(document, request("%PDF-1.7\ninvalid\n%%EOF\n", QStringLiteral("pdf")))));
	CHECK(!ok(stageSuperLyxManagedAsset(document, request(png, QStringLiteral("jpeg")))));
	CHECK(!ok(stageSuperLyxManagedAsset(document, request(png.left(10)))));
	CHECK(!ok(stageSuperLyxManagedAsset(document, request(QByteArray(10 * 1024 * 1024 + 1, '\0')))));
	QJsonObject invalid = input;
	invalid.insert(QStringLiteral("contentBase64"), QStringLiteral("Zg==\n   "));
	CHECK(!ok(stageSuperLyxManagedAsset(document, invalid)));
	QImage wide(8193, 1, QImage::Format_RGB32);
	wide.fill(Qt::black);
	CHECK(!ok(stageSuperLyxManagedAsset(document, request(raster(wide, "PNG")))));
	CHECK(!project.exists(QStringLiteral("lyx-assets")));

	CHECK(write(project.filePath(QStringLiteral("lyx-assets")), "file occupying directory"));
	CHECK(!ok(stageSuperLyxManagedAsset(document, input)));
	CHECK(QFile::remove(project.filePath(QStringLiteral("lyx-assets"))));
	QTemporaryDir const external;
	CHECK(external.isValid());
	QString const mount = project.filePath(QStringLiteral("lyx-assets"));
#ifdef Q_OS_WIN
	bool const linked = CreateSymbolicLinkW(
		reinterpret_cast<LPCWSTR>(QDir::toNativeSeparators(mount).utf16()),
		reinterpret_cast<LPCWSTR>(QDir::toNativeSeparators(external.path()).utf16()),
		SYMBOLIC_LINK_FLAG_DIRECTORY | SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE) != 0;
#else
	bool const linked = ::symlink(QFile::encodeName(external.path()).constData(),
		QFile::encodeName(mount).constData()) == 0;
#endif
	if (linked) {
		CHECK(!ok(stageSuperLyxManagedAsset(document, input)));
		CHECK(QDir(external.path()).isEmpty());
#ifdef Q_OS_WIN
		CHECK(RemoveDirectoryW(reinterpret_cast<LPCWSTR>(QDir::toNativeSeparators(mount).utf16())));
#else
		CHECK(QFile::remove(mount));
#endif
	}

	QJsonObject const staged = stageSuperLyxManagedAsset(document, input);
	if (!ok(staged))
		std::fprintf(stderr, "%s\n", qPrintable(staged.value(QStringLiteral("error")).toString()));
	CHECK(ok(staged));
	QString const relative = staged.value(QStringLiteral("relativePath")).toString();
	QString const digest = QString::fromLatin1(QCryptographicHash::hash(png, QCryptographicHash::Sha256).toHex());
	CHECK(relative == QStringLiteral("lyx-assets/") + digest + QStringLiteral(".png"));
	CHECK(staged.value(QStringLiteral("byteLength")).toInt() == png.size());
	CHECK(!staged.value(QStringLiteral("reused")).toBool());
	CHECK(validateSuperLyxManagedAssetReference(document, relative).isEmpty());
	CHECK(!validateSuperLyxManagedAssetReference(document, QStringLiteral("../") + relative).isEmpty());
	CHECK(!validateSuperLyxManagedAssetReference(document, relative + QLatin1Char('\n')).isEmpty());
	CHECK(!validateSuperLyxManagedAssetReference(missing, relative).isEmpty());
	QJsonObject const retry = stageSuperLyxManagedAsset(document, input);
	CHECK(ok(retry) && retry.value(QStringLiteral("reused")).toBool());

	QFile saved(project.filePath(relative));
	CHECK(saved.open(QIODevice::ReadOnly) && saved.readAll() == png);
	saved.close();
	CHECK(write(saved.fileName(), "tampered"));
	CHECK(!validateSuperLyxManagedAssetReference(document, relative).isEmpty());
	CHECK(!ok(stageSuperLyxManagedAsset(document, input)));
	CHECK(saved.open(QIODevice::ReadOnly) && saved.readAll() == "tampered");
	saved.close();
	CHECK(saved.remove());
	QString const wrongExtension = relative.left(relative.size() - 3) + QStringLiteral("gif");
	CHECK(write(project.filePath(wrongExtension), png));
	CHECK(!validateSuperLyxManagedAssetReference(document, wrongExtension).isEmpty());

	// Even identical bytes reached through a hard link are not a managed asset.
	QString const outside = project.filePath(QStringLiteral("outside.png"));
	CHECK(write(outside, png));
#ifdef Q_OS_WIN
	CHECK(CreateHardLinkW(reinterpret_cast<LPCWSTR>(QDir::toNativeSeparators(saved.fileName()).utf16()),
		reinterpret_cast<LPCWSTR>(QDir::toNativeSeparators(outside).utf16()), nullptr));
#else
	CHECK(::link(QFile::encodeName(outside).constData(), QFile::encodeName(saved.fileName()).constData()) == 0);
#endif
	CHECK(!validateSuperLyxManagedAssetReference(document, relative).isEmpty());
	CHECK(!ok(stageSuperLyxManagedAsset(document, input)));
	CHECK(saved.remove());
	CHECK(QFile::exists(outside));

	QString const stem = QStringLiteral("fig-1-chaos-boundary");
	QJsonObject const namedInput = namedRequest(png, stem);
	QString const nestedProfile = project.filePath(QStringLiteral("nested-profile"));
	CHECK(project.mkdir(QStringLiteral("nested-profile")));
	CHECK(!ok(stageSuperLyxManagedAsset(document, namedInput, nestedProfile)));
	CHECK(QDir(nestedProfile).isEmpty());
	QString const profileWithSeparator = QDir::toNativeSeparators(profile.path() + QLatin1Char('/'));
	QJsonObject const named = stageSuperLyxManagedAsset(document, namedInput, profileWithSeparator);
	CHECK(ok(named));
	CHECK(named.value(QStringLiteral("naming")).toString() == QStringLiteral("semantic-v1"));
	CHECK(named.value(QStringLiteral("sha256")).toString() == digest);
	CHECK(named.value(QStringLiteral("byteLength")).toInt() == png.size());
	CHECK(!named.value(QStringLiteral("reused")).toBool());
	QString const namedRelative = QStringLiteral("lyx-assets/fig-1-chaos-boundary.png");
	CHECK(named.value(QStringLiteral("relativePath")).toString() == namedRelative);
	CHECK(validateSuperLyxManagedAssetReference(document, namedRelative, profile.path()).isEmpty());
	CHECK(!validateSuperLyxManagedAssetReference(document, namedRelative).isEmpty());
	CHECK(!validateSuperLyxManagedAssetReference(document, namedRelative + QLatin1Char('\n'), profile.path()).isEmpty());
	QJsonObject const namedRetry = stageSuperLyxManagedAsset(document, namedInput, profile.path());
	CHECK(ok(namedRetry) && namedRetry.value(QStringLiteral("reused")).toBool());
	CHECK(namedRetry.value(QStringLiteral("relativePath")).toString() == namedRelative);

	image.fill(Qt::blue);
	QByteArray const blue = raster(image, "PNG");
	CHECK(!blue.isEmpty() && blue != png);
	QJsonObject const newInput = namedRequest(blue, stem);
	QString const secondRelative = QStringLiteral("lyx-assets/fig-1-chaos-boundary-2.png");
	QJsonObject const second = stageSuperLyxManagedAsset(document, newInput, profile.path());
	CHECK(ok(second) && !second.value(QStringLiteral("reused")).toBool());
	CHECK(second.value(QStringLiteral("relativePath")).toString() == secondRelative);
	CHECK(validateSuperLyxManagedAssetReference(document, secondRelative, profile.path()).isEmpty());
	image.fill(Qt::green);
	QJsonObject const third = stageSuperLyxManagedAsset(document, namedRequest(raster(image, "PNG"), stem), profile.path());
	CHECK(ok(third) && third.value(QStringLiteral("relativePath")).toString() == QStringLiteral("lyx-assets/fig-1-chaos-boundary-3.png"));
	QFile namedFile(project.filePath(namedRelative));
	CHECK(namedFile.open(QIODevice::ReadOnly) && namedFile.readAll() == png);
	namedFile.close();
	CHECK(write(namedFile.fileName(), blue));
	CHECK(!validateSuperLyxManagedAssetReference(document, namedRelative, profile.path()).isEmpty());
	QJsonObject const collisionRetry = stageSuperLyxManagedAsset(document, newInput, profile.path());
	CHECK(ok(collisionRetry) && collisionRetry.value(QStringLiteral("reused")).toBool());
	CHECK(collisionRetry.value(QStringLiteral("relativePath")).toString() == secondRelative);

	QString const longStem(64, QLatin1Char('x'));
	CHECK(ok(stageSuperLyxManagedAsset(document, namedRequest(png, longStem), profile.path())));
	QJsonObject const longCollision = stageSuperLyxManagedAsset(document, namedRequest(blue, longStem), profile.path());
	CHECK(ok(longCollision));
	QString const longRelative = longCollision.value(QStringLiteral("relativePath")).toString();
	CHECK(longRelative == QStringLiteral("lyx-assets/") + longStem + QStringLiteral("-2.png"));
	CHECK(validateSuperLyxManagedAssetReference(document, longRelative, profile.path()).isEmpty());

	QString const caseAlias = project.filePath(QStringLiteral("lyx-assets/Case-Orbit.PNG"));
	QString const casePath = QStringLiteral("lyx-assets/case-orbit.png");
	CHECK(write(caseAlias, png));
	bool const caseInsensitive = project.exists(casePath);
	QJsonObject const caseResult = stageSuperLyxManagedAsset(document,
		namedRequest(png, QStringLiteral("case-orbit")), profile.path());
	CHECK(ok(caseResult) && !caseResult.value(QStringLiteral("reused")).toBool());
	CHECK(caseResult.value(QStringLiteral("relativePath")).toString() ==
		(caseInsensitive ? QStringLiteral("lyx-assets/case-orbit-2.png") : casePath));

	QJsonObject const parallelInput = namedRequest(png, QStringLiteral("parallel-orbit-plot"));
	QJsonObject firstParallel;
	QJsonObject secondParallel;
	std::thread firstWorker([&] { firstParallel = stageSuperLyxManagedAsset(document, parallelInput, profile.path()); });
	std::thread secondWorker([&] { secondParallel = stageSuperLyxManagedAsset(document, parallelInput, profile.path()); });
	firstWorker.join();
	secondWorker.join();
	CHECK(ok(firstParallel) && ok(secondParallel));
	CHECK(firstParallel.value(QStringLiteral("relativePath")).toString() == QStringLiteral("lyx-assets/parallel-orbit-plot.png"));
	CHECK(firstParallel.value(QStringLiteral("relativePath")) == secondParallel.value(QStringLiteral("relativePath")));
	CHECK(firstParallel.value(QStringLiteral("reused")) != secondParallel.value(QStringLiteral("reused")));

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
	QByteArray const pdf = pdfFigure();
	CHECK(pdf.startsWith("%PDF-"));
	QJsonObject const pdfInput = request(pdf, QStringLiteral("pdf"));
	QJsonObject const pdfStaged = stageSuperLyxManagedAsset(document, pdfInput);
	CHECK(ok(pdfStaged));
	QString const pdfRelative = pdfStaged.value(QStringLiteral("relativePath")).toString();
	CHECK(pdfRelative == QStringLiteral("lyx-assets/")
		+ QString::fromLatin1(QCryptographicHash::hash(pdf, QCryptographicHash::Sha256).toHex())
		+ QStringLiteral(".pdf"));
	CHECK(validateSuperLyxManagedAssetReference(document, pdfRelative).isEmpty());
	CHECK(stageSuperLyxManagedAsset(document, pdfInput).value(QStringLiteral("reused")).toBool());
	QFile savedPdf(project.filePath(pdfRelative));
	CHECK(savedPdf.open(QIODevice::ReadOnly) && savedPdf.readAll() == pdf);
	savedPdf.close();
	CHECK(write(savedPdf.fileName(), pdf.left(16)));
	CHECK(!validateSuperLyxManagedAssetReference(document, pdfRelative).isEmpty());
	CHECK(!ok(stageSuperLyxManagedAsset(document, pdfInput)));
	QJsonObject const namedPdf = stageSuperLyxManagedAsset(document,
		namedRequest(pdf, QStringLiteral("phase-space-portrait"), QStringLiteral("pdf")), profile.path());
	CHECK(ok(namedPdf));
	QString const namedPdfRelative = namedPdf.value(QStringLiteral("relativePath")).toString();
	CHECK(namedPdfRelative == QStringLiteral("lyx-assets/phase-space-portrait.pdf"));
	CHECK(validateSuperLyxManagedAssetReference(document, namedPdfRelative, profile.path()).isEmpty());
#endif

	QByteArray const jpeg = raster(image, "JPEG");
	if (formats.contains("jpeg")) {
		QJsonObject const result = stageSuperLyxManagedAsset(document, request(jpeg, QStringLiteral("jpeg")));
		CHECK(ok(result));
		QString const path = result.value(QStringLiteral("relativePath")).toString();
		CHECK(path.endsWith(QStringLiteral(".jpg")));
		CHECK(validateSuperLyxManagedAssetReference(document, path).isEmpty());
	}
	QByteArray const gif = QByteArray::fromBase64("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
	if (formats.contains("gif"))
		CHECK(ok(stageSuperLyxManagedAsset(document, request(gif, QStringLiteral("gif")))));
	QByteArray const webp = raster(image, "WEBP");
	if (formats.contains("webp"))
		CHECK(ok(stageSuperLyxManagedAsset(document, request(webp, QStringLiteral("webp")))));
}

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
