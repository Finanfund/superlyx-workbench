// This file is part of LyX, the document processor.
// Licence details can be found in the file COPYING.

#include <config.h>

#include "SuperLyxManagedAsset.h"

#include <QBuffer>
#include <QCryptographicHash>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QImageReader>
#include <QLockFile>
#include <QRegularExpression>
#include <QUuid>

#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
#include <QPdfDocument>
#endif

#ifdef Q_OS_WIN
#include <qt_windows.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace lyx {
namespace frontend {
namespace {

constexpr int maximumBytes = 10 * 1024 * 1024;
constexpr int maximumBase64Length = ((maximumBytes + 2) / 3) * 4;
constexpr int maximumDimension = 8192;
constexpr qint64 maximumPixels = 32 * 1024 * 1024;
constexpr int maximumNameLength = 64;
constexpr int maximumNameAttempts = 1000;
QString const assetDirectoryName = QStringLiteral("lyx-assets");
QString const receiptDirectoryName = QStringLiteral("managed-asset-receipts-v1");

struct AssetFormat {
	char const * name;
	char const * extension;
};

AssetFormat const assetFormats[] = {
	{"png", "png"}, {"jpeg", "jpg"}, {"gif", "gif"}, {"webp", "webp"}, {"pdf", "pdf"}
};

AssetFormat const * assetFormat(QString const & key, bool byExtension = false)
{
	for (AssetFormat const & format : assetFormats)
		if (key == QLatin1String(byExtension ? format.extension : format.name))
			return &format;
	return nullptr;
}

bool hasRasterSignature(QByteArray const & bytes, QByteArray const & format)
{
	if (format == "png")
		return bytes.startsWith(QByteArray("\x89PNG\r\n\x1a\n", 8));
	if (format == "jpeg")
		return bytes.startsWith(QByteArray("\xff\xd8\xff", 3));
	if (format == "gif")
		return bytes.startsWith("GIF87a") || bytes.startsWith("GIF89a");
	return bytes.startsWith("RIFF") && bytes.mid(8, 4) == "WEBP";
}

bool isRaster(QByteArray const & bytes, QByteArray const & name)
{
	if (!hasRasterSignature(bytes, name))
		return false;
	QBuffer input;
	input.setData(bytes);
	input.open(QIODevice::ReadOnly);
	QImageReader reader(&input, name);
	reader.setAutoDetectImageFormat(false);
	QSize const size = reader.size();
	return size.width() > 0 && size.height() > 0
		&& size.width() <= maximumDimension && size.height() <= maximumDimension
		&& qint64(size.width()) * size.height() <= maximumPixels
		&& !reader.read().isNull();
}

bool isFigure(QByteArray const & bytes, AssetFormat const & format)
{
	QByteArray const name(format.name);
	if (name != "pdf")
		return isRaster(bytes, name);
#if QT_VERSION >= QT_VERSION_CHECK(6, 0, 0)
	if (!bytes.startsWith("%PDF-"))
		return false;
	QBuffer input;
	input.setData(bytes);
	input.open(QIODevice::ReadOnly);
	QPdfDocument document(nullptr);
	document.load(&input);
	return document.status() == QPdfDocument::Status::Ready && document.pageCount() > 0
		&& !document.pagePointSize(0).isEmpty();
#else
	return false;
#endif
}

QString sha256(QByteArray const & bytes)
{
	return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}

bool isSemanticName(QString const & name)
{
	static QRegularExpression const slug(QStringLiteral("\\A(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*\\z"));
	static QRegularExpression const excluded(QStringLiteral("\\A(?:[a-f0-9]+|con|prn|aux|nul|com[0-9]|lpt[0-9])\\z"));
	return name.size() <= maximumNameLength && slug.match(name).hasMatch()
		&& !excluded.match(name).hasMatch();
}

bool isSemanticBasename(QString const & name)
{
	if (isSemanticName(name))
		return true;
	int const hyphen = int(name.lastIndexOf(QLatin1Char('-')));
	if (hyphen < 0)
		return false;
	QString const digits = name.mid(hyphen + 1);
	int const suffix = digits.toInt();
	return suffix >= 2 && suffix <= maximumNameAttempts && digits == QString::number(suffix)
		&& isSemanticName(name.left(hyphen));
}

QJsonObject assetError(QString const & message)
{
	return {{QStringLiteral("ok"), false}, {QStringLiteral("error"), message}};
}

QJsonObject stagedAsset(QString const & name, QString const & digest, int bytes, bool reused, bool semantic = false)
{
	QJsonObject result{{QStringLiteral("ok"), true}, {QStringLiteral("status"), QStringLiteral("staged")},
		{QStringLiteral("relativePath"), assetDirectoryName + QLatin1Char('/') + name},
		{QStringLiteral("sha256"), digest}, {QStringLiteral("byteLength"), bytes},
		{QStringLiteral("reused"), reused}};
	if (semantic)
		result.insert(QStringLiteral("naming"), QStringLiteral("semantic-v1"));
	return result;
}

#ifdef Q_OS_WIN
LPCWSTR widePath(QString const & path)
{
	return reinterpret_cast<LPCWSTR>(path.utf16());
}

QString nativePath(QString const & path)
{
	QString const native = QDir::toNativeSeparators(path);
	if (native.startsWith(QStringLiteral("\\\\?\\")))
		return native;
	if (native.startsWith(QStringLiteral("\\\\")))
		return QStringLiteral("\\\\?\\UNC\\") + native.mid(2);
	return QStringLiteral("\\\\?\\") + native;
}

class AssetHandle {
public:
	AssetHandle() = default;
	AssetHandle(AssetHandle const &) = delete;
	AssetHandle & operator=(AssetHandle const &) = delete;
	~AssetHandle() { if (valid()) CloseHandle(value); }
	bool valid() const { return value != INVALID_HANDLE_VALUE; }
	HANDLE value = INVALID_HANDLE_VALUE;
};

bool openDirectory(AssetHandle & handle, QString const & path)
{
	handle.value = CreateFileW(widePath(path), FILE_READ_ATTRIBUTES, FILE_SHARE_READ,
		nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
	BY_HANDLE_FILE_INFORMATION info;
	return handle.valid() && GetFileInformationByHandle(handle.value, &info)
		&& (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)
		&& !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT);
}
#else
class AssetHandle {
public:
	AssetHandle() = default;
	AssetHandle(AssetHandle const &) = delete;
	AssetHandle & operator=(AssetHandle const &) = delete;
	~AssetHandle() { if (valid()) close(value); }
	bool valid() const { return value != -1; }
	int value = -1;
};
#endif

enum class AssetState { Missing, Invalid, Present };
enum class NameSpelling { Filesystem, Exact };

class ManagedAssetDirectory {
public:
	QString open(QString const & documentPath, bool create);
	bool openChild(QString const & canonicalParent, QString const & leaf, bool create);
	QString const & canonicalParent() const { return canonicalParent_; }
	AssetState read(QString const & name, QByteArray & bytes, int sizeLimit = maximumBytes,
		NameSpelling spelling = NameSpelling::Filesystem) const;
	bool publish(QString const & name, QByteArray const & bytes) const;

private:
	AssetHandle parent_;
	AssetHandle directory_;
	QString canonicalParent_;
#ifdef Q_OS_WIN
	QString path_;
#endif
};

QString ManagedAssetDirectory::open(QString const & documentPath, bool create)
{
	QFileInfo const document(documentPath);
	if (!document.isAbsolute() || !document.isFile() || document.isSymLink())
		return QStringLiteral("Figure assets require an already saved local LyX document.");
	QString const canonicalParent = QFileInfo(document.absolutePath()).canonicalFilePath();
	if (canonicalParent.isEmpty())
		return QStringLiteral("Could not locate the LyX document directory.");
	if (openChild(canonicalParent, assetDirectoryName, create))
		return {};
	return QStringLiteral("The lyx-assets path is missing, unsafe, or unavailable.");
}

bool ManagedAssetDirectory::openChild(QString const & canonicalParent, QString const & leaf, bool create)
{
	canonicalParent_ = canonicalParent;
#ifdef Q_OS_WIN
	QString const parentPath = nativePath(canonicalParent);
	if (!openDirectory(parent_, parentPath))
		return false;
	QDir const parent(canonicalParent);
	path_ = parent.filePath(leaf);
	if (create)
		parent.mkdir(leaf);
	return openDirectory(directory_, nativePath(path_));
#else
	int const flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
	parent_.value = ::open(QFile::encodeName(canonicalParent).constData(), flags);
	if (!parent_.valid())
		return false;
	QByteArray const folder = QFile::encodeName(leaf);
	if (create)
		mkdirat(parent_.value, folder.constData(), 0777);
	directory_.value = openat(parent_.value, folder.constData(), flags);
	return directory_.valid();
#endif
}

AssetState ManagedAssetDirectory::read(QString const & name, QByteArray & bytes, int sizeLimit,
	NameSpelling spelling) const
{
#ifdef Q_OS_WIN
	QString const path = nativePath(QDir(path_).filePath(name));
	AssetHandle file;
	file.value = CreateFileW(widePath(path), GENERIC_READ, FILE_SHARE_READ,
		nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
	if (!file.valid())
		return GetLastError() == ERROR_FILE_NOT_FOUND ? AssetState::Missing : AssetState::Invalid;
	BY_HANDLE_FILE_INFORMATION info;
	if (!GetFileInformationByHandle(file.value, &info) || GetFileType(file.value) != FILE_TYPE_DISK
		|| (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))
		|| info.nNumberOfLinks != 1 || info.nFileSizeHigh
		|| !info.nFileSizeLow || info.nFileSizeLow > DWORD(sizeLimit))
		return AssetState::Invalid;
	if (spelling == NameSpelling::Exact) {
		WIN32_FIND_DATAW entry;
		HANDLE const found = FindFirstFileW(widePath(path), &entry);
		if (found == INVALID_HANDLE_VALUE)
			return AssetState::Invalid;
		FindClose(found);
		if (QString::fromWCharArray(entry.cFileName) != name)
			return AssetState::Invalid;
	}
	bytes.resize(int(info.nFileSizeLow));
	DWORD count = 0;
	if (!ReadFile(file.value, bytes.data(), info.nFileSizeLow, &count, nullptr)
		|| count != info.nFileSizeLow)
		return AssetState::Invalid;
#else
	Q_UNUSED(spelling)
	AssetHandle descriptor;
	descriptor.value = openat(directory_.value, QFile::encodeName(name).constData(),
		O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC);
	if (!descriptor.valid())
		return errno == ENOENT ? AssetState::Missing : AssetState::Invalid;
	struct stat info;
	if (fstat(descriptor.value, &info) != 0 || !S_ISREG(info.st_mode) || info.st_nlink != 1
		|| info.st_size < 1 || info.st_size > sizeLimit)
		return AssetState::Invalid;
	QFile file;
	if (!file.open(descriptor.value, QIODevice::ReadOnly))
		return AssetState::Invalid;
	bytes = file.read(sizeLimit + 1);
	if (bytes.size() != info.st_size || file.error() != QFileDevice::NoError)
		return AssetState::Invalid;
#endif
	return AssetState::Present;
}

bool ManagedAssetDirectory::publish(QString const & name, QByteArray const & bytes) const
{
	// Publish only a complete file, without ever replacing an existing directory entry.
	QString const temporaryName = QStringLiteral(".stage-") + QUuid::createUuid().toString(QUuid::WithoutBraces);
#ifdef Q_OS_WIN
	QString const source = nativePath(QDir(path_).filePath(temporaryName));
	QString const target = nativePath(QDir(path_).filePath(name));
	bool ready;
	{
		AssetHandle file;
		file.value = CreateFileW(widePath(source), GENERIC_WRITE, 0,
			nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
		if (!file.valid())
			return false;
		DWORD const size = DWORD(bytes.size());
		DWORD count = 0;
		ready = WriteFile(file.value, bytes.constData(), size, &count, nullptr)
			&& count == size && FlushFileBuffers(file.value);
	}
	if (ready && MoveFileExW(widePath(source), widePath(target), MOVEFILE_WRITE_THROUGH))
		return true;
	DeleteFileW(widePath(source));
	return false;
#else
	QByteArray const temporary = QFile::encodeName(temporaryName);
	QByteArray const target = QFile::encodeName(name);
	AssetHandle descriptor;
	descriptor.value = openat(directory_.value, temporary.constData(),
		O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
	if (!descriptor.valid())
		return false;
	QFile file;
	bool const ready = file.open(descriptor.value, QIODevice::WriteOnly)
		&& file.write(bytes) == bytes.size() && file.flush() && fsync(descriptor.value) == 0;
	bool const published = ready && linkat(directory_.value, temporary.constData(),
		directory_.value, target.constData(), 0) == 0;
	unlinkat(directory_.value, temporary.constData(), 0);
	return published;
#endif
}

QString openReceiptDirectory(ManagedAssetDirectory & receipts, QString const & profilePath,
	QString const & project, bool create)
{
	if (!QDir::isAbsolutePath(profilePath))
		return {};
	QString const profile = QFileInfo(profilePath).canonicalFilePath();
	if (profile.isEmpty())
		return {};
	QString const root = QDir(profile).filePath(receiptDirectoryName);
#ifdef Q_OS_WIN
	Qt::CaseSensitivity const casing = Qt::CaseInsensitive;
#else
	Qt::CaseSensitivity const casing = Qt::CaseSensitive;
#endif
	QString const projectPrefix = project.endsWith(QLatin1Char('/')) ? project : project + QLatin1Char('/');
	if (root.compare(project, casing) == 0 || root.startsWith(projectPrefix, casing))
		return {};
	return receipts.openChild(profile, receiptDirectoryName, create) ? root : QString();
}

QString receiptName(QString const & project, QString const & name)
{
	return sha256(project.toUtf8() + '\0' + name.toUtf8()) + QStringLiteral(".sha256");
}

QJsonObject stageSemanticAsset(ManagedAssetDirectory const & directory, QString const & profilePath,
	QString const & stem, AssetFormat const & format, QByteArray const & bytes, QString const & digest)
{
	ManagedAssetDirectory receipts;
	QString const project = directory.canonicalParent();
	QString const receiptRoot = openReceiptDirectory(receipts, profilePath, project, true);
	if (receiptRoot.isEmpty())
		return assetError(QStringLiteral("Could not open the LyX profile directory for managed figure receipts."));

	// Serialize requests for this project across LyX instances sharing a profile.
	QString const lockName = sha256(project.toUtf8()) + QStringLiteral(".lock");
	QLockFile lock(QDir(receiptRoot).filePath(lockName));
	if (!lock.tryLock(5000))
		return assetError(QStringLiteral("Could not lock the managed figure receipts. Retry the staging request."));

	QString const extension = QLatin1Char('.') + QLatin1String(format.extension);
	QByteArray const checksum = digest.toLatin1();
	int const byteCount = int(bytes.size());
	for (int index = 1; index <= maximumNameAttempts; ++index) {
		QString const suffix = index == 1 ? QString() : QLatin1Char('-') + QString::number(index);
		QString const name = stem + suffix + extension;
		QByteArray existing;
		AssetState state = directory.read(name, existing, byteCount, NameSpelling::Exact);
		if (state != AssetState::Missing && (state != AssetState::Present || existing != bytes))
			continue;
		QString const receipt = receiptName(project, name);
		QByteArray recorded;
		AssetState receiptState = receipts.read(receipt, recorded, int(checksum.size()));
		if (receiptState == AssetState::Missing) {
			// Reserve the digest before publishing the figure so a retry can complete either write.
			if (!receipts.publish(receipt, checksum)) {
				receiptState = receipts.read(receipt, recorded, int(checksum.size()));
				if (receiptState == AssetState::Missing)
					return assetError(QStringLiteral("Could not write the managed figure receipt."));
			} else {
				receiptState = AssetState::Present;
				recorded = checksum;
			}
		}
		if (receiptState != AssetState::Present || recorded != checksum)
			continue;
		if (state == AssetState::Missing) {
			if (directory.publish(name, bytes))
				return stagedAsset(name, digest, byteCount, false, true);
			state = directory.read(name, existing, byteCount, NameSpelling::Exact);
			if (state == AssetState::Missing)
				return assetError(QStringLiteral("Could not publish the managed figure without replacing an existing file."));
		}
		if (state == AssetState::Present && existing == bytes)
			return stagedAsset(name, digest, byteCount, true, true);
	}
	return assetError(QStringLiteral("Could not find an available name for the managed figure."));
}

} // namespace

QJsonObject stageSuperLyxManagedAsset(QString const & documentPath, QJsonObject const & request,
	QString const & profilePath)
{
	QJsonValue const requestedName = request.value(QStringLiteral("name"));
	QString const stem = requestedName.toString();
	if (!requestedName.isUndefined() && !isSemanticName(stem))
		return assetError(QStringLiteral("Figure name must be a descriptive lowercase ASCII slug of at most 64 characters without an extension."));
	AssetFormat const * const format = assetFormat(request.value(QStringLiteral("format")).toString());
	if (!format)
		return assetError(QStringLiteral("Figure format must be png, jpeg, gif, webp, or pdf."));
#if QT_VERSION < QT_VERSION_CHECK(6, 0, 0)
	if (QLatin1String(format->name) == QStringLiteral("pdf"))
		return assetError(QStringLiteral("PDF figure staging requires SuperLyX built with Qt 6."));
#endif
	QString const base64 = request.value(QStringLiteral("contentBase64")).toString();
	if (base64.isEmpty() || base64.size() > maximumBase64Length || base64.size() % 4 != 0)
		return assetError(QStringLiteral("Figure data must be standard Base64 and at most 10 MiB decoded."));
	QByteArray const encoded = base64.toLatin1();
	QByteArray const bytes = QByteArray::fromBase64(encoded);
	if (bytes.isEmpty() || bytes.size() > maximumBytes || bytes.toBase64() != encoded)
		return assetError(QStringLiteral("Figure data must be standard Base64 and at most 10 MiB decoded."));
	if (!isFigure(bytes, *format)) {
		if (QLatin1String(format->name) == QStringLiteral("pdf"))
			return assetError(QStringLiteral("Figure data must be a readable PDF with at least one page."));
		return assetError(QStringLiteral("Figure data must match its raster format and fit within the supported image dimensions."));
	}

	ManagedAssetDirectory directory;
	QString const error = directory.open(documentPath, true);
	if (!error.isEmpty())
		return assetError(error);
	QString const digest = sha256(bytes);
	if (!requestedName.isUndefined())
		return stageSemanticAsset(directory, profilePath, stem, *format, bytes, digest);
	QString const name = digest + QLatin1Char('.') + QLatin1String(format->extension);
	QByteArray existing;
	AssetState state = directory.read(name, existing);
	if (state == AssetState::Missing) {
		if (directory.publish(name, bytes))
			return stagedAsset(name, digest, int(bytes.size()), false);
		state = directory.read(name, existing);
	}
	if (state == AssetState::Present && existing == bytes)
		return stagedAsset(name, digest, int(bytes.size()), true);
	return assetError(QStringLiteral("Could not publish the managed figure without replacing an existing file."));
}

QString validateSuperLyxManagedAssetReference(QString const & documentPath, QString const & relativePath,
	QString const & profilePath)
{
	static QRegularExpression const pattern(QStringLiteral("\\Alyx-assets/([a-z0-9-]{1,69})[.](png|jpg|gif|webp|pdf)\\z"));
	static QRegularExpression const legacyDigest(QStringLiteral("\\A[0-9a-f]{64}\\z"));
	QRegularExpressionMatch const match = pattern.match(relativePath);
	QString const basename = match.captured(1);
	bool const legacy = legacyDigest.match(basename).hasMatch();
	if (!match.hasMatch() || (!legacy && !isSemanticBasename(basename)))
		return QStringLiteral("A managed figure must use its staged lyx-assets path.");
	ManagedAssetDirectory directory;
	QString const error = directory.open(documentPath, false);
	if (!error.isEmpty())
		return error;
	QString const extension = match.captured(2);
	QString const name = basename + QLatin1Char('.') + extension;
	QByteArray expected = basename.toLatin1();
	QString const mismatch = QStringLiteral("The managed figure is missing, unsafe, or does not match its staged content.");
	if (!legacy) {
		ManagedAssetDirectory receipts;
		QString const project = directory.canonicalParent();
		if (openReceiptDirectory(receipts, profilePath, project, false).isEmpty()
			|| receipts.read(receiptName(project, name), expected, 64) != AssetState::Present)
			return mismatch;
	}
	QByteArray bytes;
	NameSpelling const spelling = legacy ? NameSpelling::Filesystem : NameSpelling::Exact;
	if (directory.read(name, bytes, maximumBytes, spelling) != AssetState::Present || sha256(bytes).toLatin1() != expected
		|| !isFigure(bytes, *assetFormat(extension, true)))
		return mismatch;
	return {};
}

} // namespace frontend
} // namespace lyx

// Modified for the SuperLyX derivative; public-source edition dated 2026-12-29.
