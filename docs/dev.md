# cleandrive 개발·환경 변수

> `README.md`에서 옮긴 개발·시험·환경 변수 세부입니다.

## 개발

- 시험: 이 폴더 맨 위에서 `node --test drive-clean/test/*.test.mjs`
- 화면 시험: `node drive-clean/test/ui-check.mjs`(가짜 뒤쪽, 창 없음)
  - `--shard 1/4`: 4개로 나눈 것 중 첫째만, 나눠서 동시에 실행할 때
- 업데이트 시험(PC 안 모의 릴리스 서버, 인터넷 안 씀)
  - `node --test drive-clean/test/update.test.mjs`: 확인, 다운로드, 검사, 교체, 복원, 프록시
  - `node --test drive-clean/test/unpacked.test.mjs`: 압축을 푼 폴더 보호, `.wsf`·`start.cmd` 실행
  - `node drive-clean/test/update-ui-check.mjs [이름]`: 안내 줄, 설정 창, 명암비
  - `node drive-clean/test/update-exe-check.mjs`: 실제 exe와 `runtime/node.exe`로 업데이트, 복원, 중단 뒤 복구
- 첫 실행 시험: `node drive-clean/test/dist-firstrun.mjs <압축을 푼 폴더> <빈 상태 폴더>`
- 자가 점검: `node drive-clean/server.mjs --selftest <빈 상태 폴더>`, 통과하면 `SELFTEST OK <버전>`(업데이트 적용 전후에도 실행)
- exe의 Node.js 설치 흐름 시험: `node drive-clean/test/launcher-check.mjs`(Windows 컴파일러로 exe를 빌드, 창 없음)
- 끝까지 시험: `node drive-clean/test/e2e.mjs`, `node drive-clean/test/e2e2.mjs`(시험 폴더에서 실제 삭제)
- 시험 결과, 캡처는 `temp/test-run` 아래에만 생김(올리지 않음)
- 시험은 `temp/test-run` 아래 직접 만든 폴더에서만 삭제
- 휴지통 시험은 자기가 넣은 시험 파일만 넣었다가 다시 꺼냄
- 캐시 위치 추가: `drive-clean/rules/rules.json`에 한 줄(경로, 종류, 앱 프로그램 이름 `procs`)
- exe 빌드: `node drive-clean/launcher/build.mjs [--version 1.2.3] [--out <폴더>]`(Windows 기본 .NET Framework 컴파일러), 결과는 `drive-clean/launcher/bin`

## 폴더 구성

| 위치 | 내용 |
| --- | --- |
| `드라이브 정리.exe` | 실행 파일(Releases zip에만 있음) |
| `runtime/node.exe` | 같이 들어 있는 Node.js(Releases zip에만 있음) |
| `LICENSES.md` | 같이 들어 있는 것의 라이선스 목록 |
| `runtime/LICENSE` | Node.js 라이선스 전문(Releases zip에만 있음)<br>저장소에서는 `licenses/node-LICENSE.txt` |
| `version.json`, `files.json` | 버전, 파일 목록과 SHA-256(Releases zip에만 있음, 업데이트에 사용) |
| `드라이브 정리.wsf` | 예비 실행 파일 |
| `drive-clean/server.mjs` | 화면 서버 |
| `drive-clean/swap.mjs` | 업데이트 파일 교체, 복구 |
| `drive-clean/keep-cli.mjs` | 화면 없이 제외 목록에 추가, 탐색기 메뉴 켜기·끄기 |
| `drive-clean/lib/` | 검사, 삭제, 업데이트 |
| `drive-clean/ui/` | 화면 |
| `drive-clean/rules/` | 캐시 규칙(`rules.json`), PC 기본값(`pc.json`) |
| `drive-clean/launcher/` | exe 소스(Releases zip에 없음) |
| `drive-clean/test/` | 부품 시험, 화면 시험(Releases zip에 없음) |

## 업데이트 구조

| 파일 | 하는 일 |
| --- | --- |
| `lib/update.mjs` | 새 버전 확인, 다운로드, 검사, 상태 |
| `lib/update-net.mjs` | 요청, 프록시, 허용 주소 |
| `lib/update-zip.mjs` | zip 검사와 압축 해제 |
| `swap.mjs` | 서버가 끝난 뒤 파일 교체, 실패하면 복구 |
| `launcher/DriveCleanLauncher.cs` | 켤 때 중단된 교체를 Node.js 없이 복구 |

- 릴리스 태그는 `v<버전>`, 파일은 `cleandrive-<버전>-win-x64.zip`과 같은 이름의 `.sha256`
- zip 안 `version.json`(이름, 버전, 저장소)과 `files.json`(경로, 크기, SHA-256)이 있어야 업데이트로 받음
- 교체 순서: 지금 파일을 `.update-prev`에 복사 → 기록(`.update-prev/swap.json`, `updates/swap.json`) → 파일별 교체 → 자가 점검 → 기록 삭제
- `swap.json`이 남아 있으면 다음에 켤 때 `.update-prev`로 되돌림
- 같은 기록을 `.update-prev/swap.json`에도 두어, 중단된 뒤 폴더를 옮기거나 이름을 바꿔도 되돌림
- 릴리스 zip은 저장소 밖 배포 도구로 만듦

| 환경 변수 | 뜻 |
| --- | --- |
| `DRIVE_CLEAN_HOME` | 상태 폴더 변경(시험용) |
| `DRIVE_CLEAN_TEST_ROOT` | 이 폴더를 보호 대상에서 뺌(시험용)<br>경로에 `/temp/`, 폴더 안에 표식 파일 `.drive-clean-test` 필요 |
| `DRIVE_CLEAN_NO_WINDOW` | 창 안 띄움 |
| `DRIVE_CLEAN_IDLE_MS` | 화면이 닫힌 뒤 종료까지 시간(ms)<br>기본 10000, 창 없이 켜면 0이고 종료 안 함 |
| `DRIVE_CLEAN_READONLY` | 삭제, 제거, 열기 요청 막음 |
| `DRIVE_CLEAN_BACKEND` | 뒤쪽 모듈 교체(시험용 가짜 모듈) |
| `DRIVE_CLEAN_NO_ELEVATE` | 관리자 확인 창 안 부름 |
| `DRIVE_CLEAN_MENU_KEY` | 탐색기 메뉴 레지스트리 키 변경(시험용)<br>`HKCU:\Software\` 아래만 받음 |
| `DRIVE_CLEAN_LAUNCHER` | 서버를 띄운 exe 경로<br>exe가 설정, 탐색기 메뉴가 이 exe를 실행 |
| `DRIVE_CLEAN_UPDATE_API` | 새 버전을 확인할 주소 변경(시험용)<br>기본 `https://api.github.com` |
| `DRIVE_CLEAN_UPDATE_HOSTS` | 다운로드를 허용할 주소 추가(시험용)<br>예: `127.0.0.1:9000`, 쉼표로 여러 개 |
| `DRIVE_CLEAN_UPDATE_NO_BOOT` | 1이면 켤 때 새 버전 확인 안 함 |
| `DRIVE_CLEAN_SELFTEST_SEC` | 자가 점검 제한 시간(초) |
| `DRIVE_CLEAN_SWAP_FAULT` | 교체를 중간에 끊음(시험용): `die`, `die-backup`, `copy` |
| `DRIVE_CLEAN_SETUP_TEST` | exe 시험용: 1이면 창 대신 표준 출력에 찍음<br>`DRIVE_CLEAN_SETUP_ANSWER`(yes·no), `_REGPATH`, `_BASE`, `_MSIEXEC`는 이 값이 1일 때만 읽음 |

