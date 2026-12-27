// The same two engraved slopes frame the opening action and the empty canvas.
// Solid paper silhouettes knock out the lines of the ridge behind each one.
function West() {
  return <g>
    <path stroke="none" fill="var(--print-cutout)" d="M0 96Q34 87 53 77T89 65C107 62 114 46 126 49S145 68 161 71C185 76 178 86 207 91S237 110 272 112V138H0Z"/>
    <path d="M5 97Q33 90 55 79T91 67C108 64 116 47 126 51S145 70 160 73C181 77 181 89 205 93Q218 96 228 102
      M39 89C62 82 66 74 90 70S114 51 124 53C133 54 142 72 159 75S183 92 204 95Q218 99 223 103
      M79 75C104 72 115 56 122 55C131 54 141 73 156 77S180 92 199 97
      M88 76C109 71 117 56 123 57C131 59 138 74 155 79S176 91 190 96
      M111 67C128 47 127 75 152 81C170 86 173 95 195 99L212 105
      M118 64C126 56 132 76 149 82S177 99 197 102
      M121 65C130 67 131 78 146 84S173 99 184 101
      M125 71C140 89 148 85 166 98S193 104 212 112
      M134 84C154 92 153 98 172 104M144 93Q164 107 182 110"/>
    <path stroke="none" fill="currentColor" d="M59 75C100 53 92 77 119 51C95 76 93 57 59 75
      M109 59C130 33 132 62 153 68C130 64 131 34 109 59
      M108 79Q122 66 124 68Q120 68 108 79M129 70Q139 81 151 82Q138 83 129 70
      M154 84Q169 90 180 98Q166 90 154 84"/>
    <path strokeOpacity=".57" d="M19 99C48 92 55 83 82 81S113 71 120 65
      M31 99C70 84 62 86 85 84S112 75 121 68
      M42 99C73 87 79 90 97 85S115 74 123 70
      M58 99C85 90 100 98 124 73
      M89 95C111 91 114 85 126 76
      M100 97Q114 93 128 80M111 96Q120 93 130 84M119 96Q126 93 132 87
      M125 97Q130 96 136 90M131 97L139 93M137 98L142 95"/>
  </g>;
}

function East() {
  return <g>
    <path stroke="none" fill="var(--print-cutout)" d="M151 119C183 117 189 99 220 96C252 93 256 75 273 73S288 61 307 59C323 58 334 77 353 79Q375 81 400 93V140H151Z"/>
    <path d="M172 117C191 111 196 100 222 98C253 95 258 77 274 75S292 62 306 61C322 59 335 79 351 81Q378 84 395 93
      M179 118C195 114 201 102 225 100S261 79 275 77S294 63 305 63C316 63 324 72 333 77
      M181 119C196 113 203 104 228 102S262 82 277 79S294 66 305 65
      M193 116C212 104 226 107 239 102C257 96 262 85 278 81S295 68 307 67
      M217 109C257 107 260 86 280 83S296 71 311 69
      M242 106C262 100 266 88 282 85S302 71 312 71
      M258 102C274 87 283 91 296 81S313 69 324 77
      M267 101C280 91 290 91 299 82S313 74 318 76
      M280 97C302 89 304 77 313 78M295 92Q310 80 316 81"/>
    <path stroke="none" fill="currentColor" d="M264 76C281 67 280 75 302 60C283 76 281 69 264 76
      M284 75C301 67 301 51 327 67C304 56 302 67 284 75M303 84Q311 75 318 77Q311 74 303 84
      M245 101Q260 92 270 84Q264 91 245 101"/>
    <path strokeOpacity=".56" d="M322 79C346 88 353 82 393 97
      M312 84C329 77 333 89 354 89T390 99
      M306 91C322 79 330 91 350 92T379 99
      M299 99C323 81 325 94 343 95S367 97 376 102
      M312 98C326 91 330 100 354 100M290 101Q306 94 309 95M273 104L298 96"/>
  </g>;
}

function Foothills() {
  return <g>
    <path stroke="none" fill="var(--print-cutout)" d="M0 88C34 89 51 79 75 79C102 79 112 96 132 97S170 115 200 119L211 132H0Z"/>
    <path d="M0 91C36 91 49 81 74 81C99 81 110 98 131 99S168 117 194 120
      M14 93C39 93 50 83 74 83S109 99 127 101S166 117 177 119
      M36 92C74 82 80 83 104 96S122 99 148 111
      M60 88C86 83 96 98 112 101S131 108 143 111
      M69 90C84 87 94 99 110 103S127 110 139 113
      M60 91C85 86 95 104 119 109M72 93C87 92 96 104 111 109M83 98L100 107
      M50 92L69 90M44 96L67 93M54 97L70 95M62 98L79 97M70 100L83 99"/>
    <path stroke="none" fill="var(--print-cutout)" d="M222 125C248 119 265 107 283 106C306 105 313 91 332 90C365 89 371 102 400 100V135H222Z"/>
    <path d="M233 124C249 120 268 109 284 108C307 107 314 93 332 92C362 91 372 104 400 102
      M248 122C267 113 274 111 285 110C308 109 315 96 330 94Q346 92 368 101
      M263 118C276 113 282 113 295 111C313 108 319 97 334 96S354 100 364 102
      M289 114C316 110 320 98 334 98Q344 98 351 101
      M312 109C327 102 330 97 344 102M324 107L334 104
      M343 104L362 106M335 107L353 109M332 110L344 111"/>
  </g>;
}

export function Moonrise({ border = false }: { border?: boolean }) {
  return <svg aria-hidden="true" className="eyes-print" viewBox={border ? '62 26 276 92' : '0 0 400 156'}
    preserveAspectRatio={border ? 'none' : 'xMidYMid meet'} fill="none" stroke="currentColor"
    strokeWidth=".9" strokeLinejoin="round" strokeLinecap="round">
    <defs>
      {/* Fade just the paper cutouts before they reach the water, leaving the strokes intact. */}
      <linearGradient id={border ? 'eyes-border-shore' : 'eyes-shore'} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="115" y2="127">
        <stop stopColor="var(--print-paper)"/>
        <stop offset="1" stopColor="var(--print-paper)" stopOpacity="0"/>
      </linearGradient>
    </defs>
    {!border && <>
      <circle cx="206" cy="54" r="45" fill="currentColor" stroke="none"/>
      <g transform="translate(-23 22) scale(1 .79)">
        <path fill="var(--print-cutout)" stroke="none" d="M67 75L133 59C151 62 156 48 166 51C176 54 177 64 191 65S205 75 220 71C239 66 243 49 252 50S273 69 291 71V130H67Z"/>
        <path strokeOpacity=".57" d="M130 62C153 65 157 51 166 53S177 66 191 67S205 77 220 73C239 68 244 51 252 52S273 71 291 73
          M143 64C157 61 161 51 169 57S177 68 190 69S204 79 220 75C239 70 247 50 255 55L273 69
          M151 64C171 51 167 69 188 71S202 82 222 77C239 73 249 53 255 58L269 69
          M158 65C166 58 172 72 186 73S201 85 223 79C242 74 248 59 254 60L266 70
          M180 75Q206 85 216 83C238 81 247 65 254 63L264 71
          M195 84C229 96 247 67 254 66L262 73M218 88C230 88 247 74 253 70M238 85L254 74"/>
      </g>
      <path strokeWidth="1.25" d="M267 31q5 0 7 4q1-6 8-8M289 39q3 0 5 3q1-4 5-5M282 48q2 0 4 2q1-3 4-4"/>
    </>}
    <g strokeOpacity=".85">
      <g transform="translate(0 -23) scale(1 1.23)"><West/></g>
      <East/>
    </g>
    <Foothills/>
    {!border && <g>
      <path strokeWidth=".7" strokeOpacity=".6" d="M52 108h23m9 4h25m-35 3h20m7 2h34m-18 3h29m-59 2h17
        M262 118h38m-14-3h24m-11 5h18m-4-8h29m-24-2h12M122 126h41m-13 4h12m83-5h40m-47 6h15m-102 5h22"/>
      <path stroke="none" fill="currentColor" d="M156 122l48-1 23 1-32 1zM180 126l35-1 41 1-41 1z
        M145 130l38-1 26 1-14 1zM201 133l22-1 22 1-35 1zM167 137l22-1 26 1-27 1z
        M199 141l18-1 18 1-24 1zM179 145l21-1 9 1-21 1zM196 149l16-1 6 1z"/>
    </g>}
  </svg>;
}
