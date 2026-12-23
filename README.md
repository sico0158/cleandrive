# cleandrive (드라이브 정리)

Windows 드라이브를 검사해 지워도 되는 파일을 찾고, 체크한 것만 지우는 도구입니다.\
설치 없이 받은 폴더에서 바로 실행합니다.

> **English summary.** A small Windows disk cleanup tool: it scans your drives, lists what is probably safe to remove (caches, temp files, leftovers of uninstalled programs, old unused folders, duplicate copies, recycle bin), and deletes only what you tick. The window text is Korean only. Rows marked "삭제 가능" (safe to remove) are ticked from the start and are deleted for good, not moved to the recycle bin. It needs Windows 11 (x64) and opens in Microsoft Edge (Chrome or the default browser when Edge is missing). The release zip comes with its own Node.js, so nothing has to be installed; a source checkout needs Node.js 24 or newer. There are no npm packages. It looks for a new release on GitHub when it starts and installs one only when you press the button. It deletes files, so read the list before you press the button; there is no warranty (MIT license).

## 기능

- 캐시, 임시 파일, 제거한 프로그램의 잔여 폴더, 장기 미사용 폴더, 중복 파일, 휴지통 검사
- 항목마다 이유 표시: 자동 재생성(캐시), 재다운로드 가능(설치 파일), 이전 기록(로그), 삭제한 파일(휴지통), N개월 미사용(장기 미사용, 한 달 미만은 N일 미사용)
- 미사용 기간: 6개월·1년·2년 버튼, 또는 옆 칸에서 값 변경
  - 칸에 지금 값 표시(처음 12), 버튼을 누르면 칸 값도 같이 바뀜
  - `−`·`+` 버튼과 ↑·↓ 키로 1씩 변경(0.4초 뒤 적용), 직접 입력은 Enter나 칸 밖 클릭으로 적용, Esc로 취소
  - 검사 중이거나 검사를 중지한 상태에서는 흐리게 표시되고 변경 불가, 검사가 끝나면 변경 가능
  - `45d`·`45일`은 일, `3m`·`3개월`은 개월, 숫자만이면 칸 옆 단위
  - 단위 글자를 누르면 칸의 숫자가 다른 단위로 바뀜, 6개월·1년·2년 상태에서는 Enter나 칸 밖 클릭 뒤 적용
  - 범위 1~120개월, 1~3650일, 처음 값 1년
  - 고른 값은 PC별로 남아 다음 실행에 그대로 씀
- 검사 중에도 다 찾은 종류는 바로 삭제 가능
- 아직 찾는 중인 종류는 체크 칸 잠금, 그 종류 검사가 끝나면 풀림
- "검사 중지"로 바로 종료(찾은 항목은 남음), "다시 검사"로 처음부터 재검사
- "선택 항목만"으로 체크한 항목만 표시, 켠 채 체크를 풀어도 그 줄은 보기를 끄거나 분류를 바꿀 때까지 남음
- "크기", "마지막 사용" 머리 칸으로 정렬, 기본은 큰 크기 순
- 페이지 파일, 최대 절전 파일 크기 표시(삭제 대상 아님)
- 이름·버튼 옆 ⓘ에 마우스를 올리면 그 기능 설명이 풍선으로 뜸
- 삭제 직전, 직후의 여유 공간 표시
- "장기 미사용"의 설치된 프로그램, Steam 게임 줄은 줄 안 "제거"로 그 프로그램의 제거 창을 띄움
  - 관리자 권한이 필요한 제거 프로그램은 관리자 확인 창을 거침
  - 못 켜면(파일 없음, 확인 거절 등) 화면 아래 알림에 이유 표시
- 새 버전 확인과 업데이트, 이전 버전 복원(아래 "업데이트")

## 요구 사항

| 항목 | 조건 |
| --- | --- |
| Windows | Windows 11 x64<br>Home 빌드 26200, 26300에서 시험 |
| Node.js | Releases zip에 들어 있어 설치 불필요<br>소스만 받은 경우 24 이상, `node`가 PATH에 있어야 함<br>24.22.3에서 시험<br><https://nodejs.org> |
| 브라우저 | Microsoft Edge<br>없으면 Chrome, 둘 다 없으면 기본 브라우저 |

npm 패키지가 없어 `npm install`은 필요 없습니다. 내부에서 Windows 기본 PowerShell 5.1을 씁니다.\
인터넷은 새 버전 확인과 다운로드(GitHub), 공용 캐시 규칙 목록, 화면 글꼴(Pretendard, jsdelivr), Node.js 설치(소스만 받은 PC에서 "예"를 고른 때)에만 씁니다.\
인터넷이 없어도 검사와 삭제는 그대로 됩니다. 규칙 목록의 항목만 빠지고, 글꼴은 Windows 기본 글꼴로 보입니다.

## 실행

1. Releases에서 `cleandrive-<버전>-win-x64.zip`을 받아 새 폴더에 압축을 풉니다.\
   푼 파일은 모두 같은 폴더에 둡니다. 파일 확인용 SHA-256은 `cleandrive-<버전>-win-x64.zip.sha256`에 있습니다.
2. `드라이브 정리.exe`를 실행합니다.\
   검은 창 없이 창 하나가 뜹니다.
3. 창이 열리면 검사가 자동으로 시작됩니다.\
   왼쪽에서 드라이브를 더 체크하면 체크한 드라이브 전체를 다시 검사합니다. 체크를 풀면 목록에서 빠집니다.
4. 지울 항목을 확인하고 "제거"를 누릅니다.

- 같은 폴더의 `runtime/node.exe`로 실행, 없으면 PATH의 Node.js 사용
- 둘 다 없거나 PATH의 Node.js가 24 미만이면 exe가 설치할지 묻는 창을 띄움(탐색기 폴더 메뉴도 같음)
  - "예": winget이 있으면 winget(`OpenJS.NodeJS.LTS`), 없으면 nodejs.org 공식 설치 파일(Windows x64 msi)
  - msi는 같은 폴더의 `SHASUMS256.txt`로 SHA-256을 확인하고, 서명자가 OpenJS Foundation인지 확인한 뒤 실행(그동안 다른 프로그램이 파일을 바꾸지 못함)
  - 설치 중 작은 진행 창, 관리자 확인 창이 뜰 수 있음
  - 설치가 끝나면 PATH를 레지스트리에서 다시 읽어 바로 이어서 켜짐(다시 실행할 필요 없음)
  - "아니요": nodejs.org 주소를 안내하고 종료
  - 인터넷 없음, 다운로드 실패, SHA-256 불일치, 서명 확인 실패, 설치 취소(관리자 확인 거절), 설치 실패(코드), PC 다시 시작 필요는 창으로 알리고 종료
- `드라이브 정리.wsf`, `start.cmd`는 설치를 묻지 않음(wsf는 "Node.js 없음" 알림, start.cmd는 알림 없음)
- exe가 안 열리면 `드라이브 정리.wsf`나 `drive-clean/start.cmd`로 실행(`start.cmd`는 검은 창이 잠깐 떴다 사라짐)
- 소스만 받은 경우(Download ZIP, `git clone`) exe 없음
  - 위 예비 파일로 실행하거나 `node drive-clean/launcher/build.mjs`로 만든 exe를 `drive-clean` 폴더 옆에 둠
- exe는 서명이 없어 Windows 실행 경고가 뜰 수 있음
- exe는 `node drive-clean/server.mjs`를 숨김 창으로 띄움(소스 `drive-clean/launcher/DriveCleanLauncher.cs`)
- 창을 닫으면 10초 안에 뒤쪽 프로세스도 종료
- 화면은 이 PC(127.0.0.1)에서만 열림

## 업데이트

1. 켤 때 GitHub Releases에 새 버전이 있는지 확인합니다. (6시간에 한 번)
2. 새 버전이 있으면 화면 위에 안내 줄이 뜹니다. "업데이트"를 누르면 다운로드합니다.
3. 파일 검사가 끝나면 "다시 시작"을 누릅니다. 창이 닫히고 새 버전으로 다시 열립니다.

- 버튼을 누르기 전에는 아무것도 다운로드하거나 교체하지 않음
- "나중에": 그 버전 안내를 3일 동안 숨김
- 검사 중, 삭제 중, 제거 프로그램 실행 중에는 "다시 시작" 불가
- 적용 전 확인: zip의 SHA-256, 파일별 SHA-256, 새 버전 자가 점검
- 적용 뒤 자가 점검에 실패하거나 중간에 꺼지면 이전 버전으로 자동 복구
- 설정, 제외 목록, 삭제 기록은 그대로 유지
- 압축을 푼 폴더에 직접 넣은 파일은 그대로 둠

오른쪽 위 "설정"에서 다음을 할 수 있습니다.

| 항목 | 내용 |
| --- | --- |
| 자동 확인 | 켤 때 확인 켜기, 끄기 |
| 프록시 | 비워 두면 환경 변수와 Windows 프록시 설정 사용<br>예: `10.0.0.1:8080`<br>아이디와 비밀번호가 든 주소는 저장 불가 |
| 지금 확인 | 새 버전 바로 확인 |
| 파일로 업데이트 | 인터넷이 막힌 PC용<br>다른 PC에서 받은 zip과 `.sha256`을 같은 폴더에 두고 zip 선택 |
| 이전 버전으로 | 업데이트 직전 버전으로 복원 |

- 이전 버전은 프로그램 폴더의 `.update-prev`에 하나만 보관
- Program Files처럼 쓰기 권한이 없는 폴더에 풀면 업데이트 불가, 다른 폴더로 옮긴 뒤 사용
- 소스만 받은 경우 업데이트 버튼 비활성, `git pull` 사용
- 업데이트 기록: `%LOCALAPPDATA%/drive-clean/updates/swap.log`

## 삭제 방식

**파일을 실제로 지우는 도구입니다. 보증은 없고(MIT), 삭제 결과는 사용자 책임입니다.**\
"제거" 전에 체크된 항목을 확인하세요.

| 항목 | 기본 선택 | 삭제 |
| --- | --- | --- |
| 삭제 가능 | 체크 | 영구 삭제(휴지통 안 거침) |
| 확인 필요 | 체크 안 함 | 휴지통으로 이동<br>화면 아래 "휴지통으로 이동 \| 영구 삭제"에서 "영구 삭제"를 선택하면 영구 삭제 |

- 휴지통 한도 초과, 휴지통 없는 드라이브: 확인 창에서 "영구 삭제" 또는 "건너뛰기"
- 휴지통 항목은 기록 파일만 남은 것도 같이 삭제("기록만 남은 항목 N개"로 표시)
- 휴지통 안의 지운 작업 폴더(`.git` 있는 폴더)는 남기고 나머지만 비움, 결과 창 건너뜀에 "보호 위치"로 표시
- 휴지통이 1MB 미만이면 기록만 남은 항목은 "휴지통 잔여 기록" 항목으로 따로 표시, 복원할 수 있는 것은 제외
- 검사 시작 뒤 휴지통에 들어간 것은 그 검사에서 제외
- 프로그램이 실행 중인 항목은 "실행 중" 표시, 삭제 안 함
- 휴지통으로 이동한 용량은 휴지통을 비워야 여유 공간에 반영
- 여유 공간에는 삭제 중 다른 프로그램이 쓰거나 비운 양도 반영
- 삭제 기록: `%LOCALAPPDATA%/drive-clean/log.tsv`

## 관리자 권한

- 검사와 대부분의 삭제는 일반 권한
- "관리자", "권한 오류" 태그 항목을 삭제할 때만 관리자 확인 창이 한 번 뜸, 거절하면 그 항목만 건너뜀
- "권한 오류": 지금 계정으로 삭제할 수 없는 항목
  - 관리자 권한으로 소유권, 권한을 고친 뒤 바로 삭제(휴지통 안 거침)
  - 그중 "확인 필요" 항목은 확인 창에서 "영구 삭제"를 선택해야 삭제, 기본값 "건너뛰기"

## 보호 대상

목록에 나오지 않고, 삭제 직전에도 한 번 더 확인합니다.

- Windows 폴더, 시스템 파일
- 사용자 폴더, 바탕 화면, 문서, 다운로드, Program Files 같은 넓은 폴더 자체(안쪽 항목은 후보가 될 수 있음)
- OneDrive 폴더
- `.git`이 있는 폴더와 그 아래
- 계정 설정 폴더(`.ssh`, `.gitconfig`, `.claude`, `.codex`, `.agents`)
- 압축을 푼 이 도구 폴더 전체, 상태 폴더(`%LOCALAPPDATA%/drive-clean`)
  - 드라이브 맨 위나 다운로드 폴더에 바로 풀었으면 이 도구의 파일만 보호
- 인증서 폴더(`NPKI`, `GPKI`, `EPKI`)는 "잔여 폴더" 후보에서 제외

## 설정

"제외 목록" 기본값은 다운로드 폴더(`%USERPROFILE%/Downloads`) 하나입니다.\
게임, 녹화 폴더처럼 남길 폴더가 "장기 미사용"에 나오면 그 항목의 "제외"를 누릅니다.\
목록은 `%LOCALAPPDATA%/drive-clean/keep.json`에 PC별로 저장됩니다.\
미사용 기간은 같은 폴더 `settings.json`(`period`, 예 `45d`)에 저장됩니다.

폴더 전체를 추가하려면 "제외 목록" 위 경로 칸이나 탐색기 폴더 우클릭 메뉴를 씁니다(`docs/keep-folder.md`).

미리 정하려면 `%LOCALAPPDATA%/drive-clean/pc.json`을 만듭니다.\
저장소의 `drive-clean/rules/pc.json`과 합쳐 읽어서 저장소 파일은 고치지 않아도 됩니다.

```json
{
  "*": {
    "protect": ["D:/Work"],
    "protectNames": ["projects"],
    "keepSeed": [{ "key": "D:/Games", "label": "게임 폴더" }]
  }
}
```

| 키 | 설명 |
| --- | --- |
| `protect` | 지킬 경로 |
| `protectNames` | 위치와 상관없이 지킬 폴더 이름 |
| `keepSeed` | "제외 목록" 초기값<br>처음 실행 전에 적어야 반영<br>한 번 실행한 뒤에는 화면의 "제외" 버튼으로 추가 |

`"*"` 대신 PC 이름(`hostname`)을 쓰면 그 PC에만 적용됩니다.

## Windows 보안의 제어된 폴더 액세스

- 켜진 PC에서는 보호 폴더(문서, 사진, 동영상, 음악, 즐겨찾기, 직접 추가한 폴더) 아래 항목에 "Windows 보안" 태그가 붙고 삭제 안 함
- Windows 보안 설정은 바꾸지 않음

## 캐시 규칙 출처

- 일부 캐시 위치는 [Winapp2](https://github.com/MoscaDotTo/Winapp2) 목록(`Winapp2.ini`, CC BY-SA 4.0)에서 가져옴
- 목록 파일은 저장소에 없고, 켤 때 받아 `%LOCALAPPDATA%/drive-clean`에 두고 7일마다 다시 받음
- `drive-clean/rules/rules.json`은 직접 작성한 규칙

## 테스트 환경

| 구분 | 내용 |
| --- | --- |
| 시험한 PC | 2대, Windows 11 Home, Edge<br>빌드 26200: 내장 드라이브 3개(SSD 2, HDD 1), 제어된 폴더 액세스 켬<br>빌드 26300: Node.js 24.22.3, 업데이트 시험 |
| 방법 | 실제 드라이브는 읽기 전용 검사<br>삭제는 시험용 폴더에서만<br>부품 시험 197개, 화면 시험 84개, 업데이트 화면 확인 70개, 시험 폴더 끝까지 시험 2세트<br>업데이트는 PC 안 모의 릴리스 서버로 적용, 복원, 중단 뒤 복구 시험<br>exe의 Node.js 설치 흐름 시험(가짜 node·winget·msiexec, 창 대신 출력, nodejs.org는 읽기만) |
| 시험 안 함 | Windows 10, 한국어가 아닌 Windows, ARM64<br>도메인 계정, 회사 보안 프로그램이 있는 PC<br>USB, 외장, 네트워크 드라이브<br>Node.js가 없거나 24 미만인 실제 PC, 실제 Node.js 설치(winget, msi), 설치 때 실제 관리자 확인 창<br>Edge가 없는 PC<br>실제 관리자 확인 창을 거친 삭제, 다른 관리자 계정 승인<br>Defender가 아닌 백신<br>내려받은 exe의 실행 경고<br>회사 프록시를 거친 업데이트 |

## 개발

폴더 구성, 시험 명령, 캐시 규칙 추가, exe 빌드, 환경 변수 목록은 저장소의 `docs/dev.md`에 있습니다. (Releases zip에는 없음)

## 라이선스

MIT 라이선스입니다. 전문은 `LICENSE`에 있습니다.\
Releases zip에 들어 있는 Node.js의 라이선스 전문은 `runtime/LICENSE`, 목록은 `LICENSES.md`에 있습니다.\
Winapp2 목록은 포함하지 않으며 CC BY-SA 4.0을 따릅니다.\
화면 색과 크기 값은 CUI(<https://github.com/yappologistic/CUI>, MIT)의 디자인 규칙을 따랐고 코드는 가져오지 않았습니다.
