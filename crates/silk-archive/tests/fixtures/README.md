`sample.zip`은 한글 경로, 디렉터리, deflate 압축 항목을 포함합니다.
`sample.tar.gz`는 gzip 필터를 거친 TAR 목록 읽기를 검사합니다.
두 파일의 테스트 내용은 `hello`입니다.

`rar.uu`와 `rar5.uu`는 libarchive 공식 테스트 자료이며, `.rar`는 uuencode를 해제한 사본입니다.
원본:
- https://github.com/libarchive/libarchive/blob/master/libarchive/test/test_read_format_rar.rar.uu
- https://github.com/libarchive/libarchive/blob/master/libarchive/test/test_read_format_rar5_stored.rar.uu

함께 제공한 `libarchive-COPYING.txt`를 참조하세요.

`rar5-encrypted-names.rar`는 RAR5 형식 문서를 따라 직접 만든 파일로, 파일 이름까지 암호화되어 있습니다(암호 `secret`).
